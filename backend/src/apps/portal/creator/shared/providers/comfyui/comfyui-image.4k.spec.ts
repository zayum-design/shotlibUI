/**
 * ComfyUI 图片 4K 契约（2026-11-23，两段式）
 *
 * 背景：ComfyUI 走自建服务器（Qwen-Image-2.1 GGUF / MiniMax H3-Image）。
 * 这两个模型**直出 4096 会外推出训练分布**（远景人脸糊）——与视频链路同因同策，
 * 4K 档走「低清生成 → 超分 → 归一到长边 4096」。
 *
 * ⚠️ 关键：**两段是两次独立提交**，不是把两段串进同一个 prompt。
 *   依据 comfyui-test/relayvsr 官方对接文档（docs/02 第 7 节
 *   「和 shotlib 生成流程对接」）：平台侧只能连到生成实例（超分实例仅监听本机），
 *   H3 生成权重（12.5GB）与 RelayVSR 超分权重（9.4GB bf16）不能同驻显存，
 *   官方明确要求「把超分做成生成之后的独立一步…两步之间插一次 /free 就干净了」。
 *   单任务串联会让显存峰值翻倍 ⇒ 4090 上大概率 OOM。
 *
 * 本 spec 锁六类易复发的不变量：
 * ① 变体声明：4 个图片变体声明 workflow_by_resolution['4k']（= 超分段工作流）
 *    与 canvas_by_resolution['4k']（= 超分**前**的生成画布）；
 * ② 超分工作流结构：LoadImageOutput → RelayVSRUpscale → ImageScale → SaveImage，
 *    且**只有一个输出节点**（留两个 Save 会同时产出低清与 4K 两张图）；
 * ③ 超分参数：bundle=RelayVSR_X2 与 sr_ratio=2 配对（x2 权重只能 sr_ratio=2），
 *    ImageScale 的 crop 必须 disabled（center crop 会把整幅细节平移，
 *    实测忠实度 0.35 vs 0.98）；
 * ④ 占位符齐全：__UPSCALE_WIDTH__ / __UPSCALE_HEIGHT__ / __OUTPUT_IMAGE_1__
 *    必须存在（缺一个则归一尺寸没注入、或读不回第一段产物）；
 * ⑤ **生成段用默认工作流**（超分是另一次提交）——防回归成单任务串联；
 * ⑥ 档位判据严格：变体**没声明** 4k 工作流时，即使请求 4k 也不走 4K 画布分支
 *    （否则会出现「假 4K」：画布按 4K 分支算、却用普通工作流出图）。
 */
import { ComfyUIImageAdapter } from './comfyui-image.adapter';
import {
  findVariant,
  loadWorkflowTemplate,
  pickVariantWorkflowKey,
  resolveImageUpscaleTarget,
  scaleAspectToLongSide,
  RESOLUTION_UPSCALE_4K,
} from './comfyui-shared';
import { injectWorkflow } from './comfyui-workflow';

const modelJson = require('./model.json');

const VARIANTS: any[] = modelJson?.variants || [];
const IMAGE_VARIANTS_4K = [
  'qwen-image-t2i',
  'qwen-image-edit',
  'minimax-h3-image-t2i',
  'minimax-h3-image-edit',
];
const UPSCALE_WORKFLOW_KEY = 'comfyui-image-upscale-4k';

describe('图片 4K 变体声明（model.json）', () => {
  it.each(IMAGE_VARIANTS_4K)('%s 声明了 4k 超分工作流与超分基线画布', (id) => {
    const v = VARIANTS.find((x) => x.id === id);
    expect(v).toBeDefined();
    expect(v.type).toBe('image');
    expect(v.workflow_by_resolution?.[RESOLUTION_UPSCALE_4K]).toBe(
      UPSCALE_WORKFLOW_KEY,
    );
    expect(v.canvas_by_resolution?.[RESOLUTION_UPSCALE_4K]).toBeDefined();
    // 能力声明：支持 4K ⇒ max_resolution 至少到 4096
    expect(v.supports.resolutions).toContain(RESOLUTION_UPSCALE_4K);
    expect(v.supports.max_resolution).toBe('4096x4096');
  });

  it('未声明 4k 的变体（如 M4Max 优化版）不得有 4k 工作流', () => {
    const v = VARIANTS.find((x) => x.id === 'qwen-image-t2i-m4max');
    expect(v).toBeDefined();
    expect(v.workflow_by_resolution?.[RESOLUTION_UPSCALE_4K]).toBeUndefined();
    expect(v.supports.resolutions || []).not.toContain(RESOLUTION_UPSCALE_4K);
  });

  it('按档位选工作流：4k 取超分工作流，其余取默认（生成段）工作流', () => {
    const v = VARIANTS.find((x) => x.id === 'minimax-h3-image-t2i');
    expect(pickVariantWorkflowKey(v, RESOLUTION_UPSCALE_4K)).toBe(
      UPSCALE_WORKFLOW_KEY,
    );
    expect(pickVariantWorkflowKey(v, '2k')).toBe('minimax-h3-image-t2i');
    expect(pickVariantWorkflowKey(v, undefined)).toBe('minimax-h3-image-t2i');
  });
});

describe('图片 4K 超分工作流结构（第二段，独立于生成段）', () => {
  const wf = loadWorkflowTemplate(UPSCALE_WORKFLOW_KEY) as any;

  it('超分段链路：LoadImageOutput → RelayVSRUpscale → ImageScale → SaveImage', () => {
    expect(wf.load_image?.class_type).toBe('LoadImageOutput');
    expect(wf.relayvsr_upscale?.class_type).toBe('RelayVSRUpscale');
    expect(wf.scale?.class_type).toBe('ImageScale');
    expect(wf.save?.class_type).toBe('SaveImage');

    // 读回第一段产物（在 output 目录）
    expect(wf.relayvsr_upscale.inputs.images).toEqual(['load_image', 0]);
    // 超分 → 归一 → 落盘
    expect(wf.scale.inputs.image).toEqual(['relayvsr_upscale', 0]);
    expect(wf.save.inputs.images).toEqual(['scale', 0]);
  });

  it('超分参数：bundle=RelayVSR_X2 与 sr_ratio=2 配对（x2 权重只能 sr_ratio=2）', () => {
    expect(wf.relayvsr_model?.class_type).toBe('RelayVSRModelLoader');
    expect(wf.relayvsr_model.inputs.bundle).toBe('RelayVSR_X2');
    expect(wf.relayvsr_upscale.inputs.sr_ratio).toBe(2);
    expect(wf.relayvsr_upscale.inputs.model).toEqual(['relayvsr_model', 0]);
  });

  it('归一必须 lanczos + crop=disabled（center crop 会平移细节、忠实度崩到 0.35）', () => {
    expect(wf.scale.inputs.upscale_method).toBe('lanczos');
    expect(wf.scale.inputs.crop).toBe('disabled');
  });

  it('只有一个输出节点（否则同时产出低清与 4K 两张）', () => {
    const outputs = Object.values(wf).filter(
      (n: any) => n?.class_type === 'SaveImage',
    );
    expect(outputs.length).toBe(1);
  });

  it('占位符齐全：归一宽高 + 第一段产物路径', () => {
    expect(wf.scale.inputs.width).toBe('__UPSCALE_WIDTH__');
    expect(wf.scale.inputs.height).toBe('__UPSCALE_HEIGHT__');
    expect(wf.load_image.inputs.image).toBe('__OUTPUT_IMAGE_1__');
    expect(wf.relayvsr_upscale.inputs.seed).toBe('__SEED__');
  });

  it('超分段不含生成节点（证明它不是单任务串联工作流）', () => {
    const classTypes = Object.values(wf).map((n: any) => n?.class_type);
    expect(classTypes).not.toContain('KSampler');
    expect(classTypes).not.toContain('UNETLoader');
    expect(classTypes).not.toContain('MiniMaxH3ImageConditioning');
  });
});

describe('4K 交付尺寸归一', () => {
  it('横屏：长边 4096、短边按比例', () => {
    expect(resolveImageUpscaleTarget(2048, 1152)).toEqual({
      width: 4096,
      height: 2304,
    });
  });

  it('竖屏：长边 4096', () => {
    const t = resolveImageUpscaleTarget(1536, 2048);
    expect(t.height).toBe(4096);
    expect(t.width).toBe(3072);
  });

  it('正方形：长边 4096 且像素量在上限内（单帧，不是流式）', () => {
    const t = resolveImageUpscaleTarget(2048, 2048);
    expect(Math.max(t.width, t.height)).toBe(4096);
    expect(t.width * t.height).toBeLessThanOrEqual(4096 * 2304 * 2);
  });

  it('极端画幅（超宽）触发像素量上限保护：等比缩小不超上限', () => {
    const t = resolveImageUpscaleTarget(8192, 1024);
    expect(t.width * t.height).toBeLessThanOrEqual(4096 * 2304 * 2);
  });

  it('非法尺寸兜底为 4096 方形', () => {
    expect(resolveImageUpscaleTarget(0, 0)).toEqual({
      width: 4096,
      height: 4096,
    });
  });

  it('超分前画布按目标长边放大（画幅表是 540p 基准，直接用会超分后仍不到 4K）', () => {
    const scaled = scaleAspectToLongSide({ width: 960, height: 544 }, 2048);
    expect(scaled.width).toBe(2048);
    expect(scaled.height).toBe(1152);
  });
});

describe('4K 超分工作流占位符注入', () => {
  it('注入后归一尺寸与第一段产物路径落到位，且无残留占位符', () => {
    const wf = loadWorkflowTemplate(UPSCALE_WORKFLOW_KEY) as any;
    const injected = injectWorkflow(wf, {
      prompt: '',
      width: 4096,
      height: 2304,
      seed: 12345,
      upscaleWidth: 4096,
      upscaleHeight: 2304,
      images: { OUTPUT_IMAGE_1: 'shotlib/h3_image_t2i_00248_.png' },
    }) as any;
    expect(injected.scale.inputs.width).toBe(4096);
    expect(injected.scale.inputs.height).toBe(2304);
    expect(injected.load_image.inputs.image).toBe(
      'shotlib/h3_image_t2i_00248_.png',
    );
    expect(injected.relayvsr_upscale.inputs.seed).toBe(12345);
    const text = JSON.stringify(injected);
    expect(text).not.toContain('__UPSCALE_WIDTH__');
    expect(text).not.toContain('__UPSCALE_HEIGHT__');
    expect(text).not.toContain('__OUTPUT_IMAGE_1__');
    expect(text).not.toContain('__SEED__');
  });
});

describe('变体自愈查找', () => {
  it('按 id 能取到带 4k 声明的变体', () => {
    const v = findVariant(VARIANTS, 'minimax-h3-image-t2i', 'image');
    expect(v?.workflow_by_resolution?.[RESOLUTION_UPSCALE_4K]).toBe(
      UPSCALE_WORKFLOW_KEY,
    );
  });
});

describe('4K 档的生成画布（超分前）计算', () => {
  function makeAdapter(): any {
    const adapter = new ComfyUIImageAdapter();
    (adapter as any).doInitialize();
    return adapter;
  }

  function canvasOf(
    adapter: any,
    modelId: string,
    parameters: Record<string, any>,
  ): { width: number; height: number } {
    const out = adapter.transformRequest({
      modelId,
      taskType: 'image',
      operation: 'generate',
      input: { text: '测试提示词' },
      parameters,
    });
    return { width: out.width, height: out.height };
  }

  it('H3 文生图：4K 档生成画布按 4MP 面积（官方调优区），不是 4096 直出', () => {
    const adapter = makeAdapter();
    const c = canvasOf(adapter, 'minimax-h3-image-t2i', {
      aspectRatio: '1:1',
      resolution: '4k',
    });
    // 1:1 的 4MP ≈ 2048×2048 ⇒ 超分 x2 后正好落到长边 4096
    expect(Math.max(c.width, c.height)).toBeLessThanOrEqual(2048);
    expect((c.width * c.height) / 1024 / 1024).toBeGreaterThan(3.5);
  });

  it('Qwen 文生图：4K 档生成画布按长边 2048（超分后落 4096）', () => {
    const adapter = makeAdapter();
    const c = canvasOf(adapter, 'qwen-image-t2i', {
      aspectRatio: '16:9',
      resolution: '4k',
    });
    expect(Math.max(c.width, c.height)).toBe(2048);
  });

  it('请求未带 aspectRatio 时，档位分支必须从宽高反推比例（头像 1:1 不许变 16:9）', () => {
    const adapter = makeAdapter();
    // 头像链路：只有正方形宽高，没有 aspectRatio
    const c = canvasOf(adapter, 'qwen-image-t2i', {
      resolution: '4k',
      width: 4096,
      height: 4096,
    });
    // 画布必须仍是正方形（比例若回落 16:9 ⇒ 面积放大后变成 2730x1546 的横图）
    expect(c.width).toBe(c.height);
    expect(Math.max(c.width, c.height)).toBe(2048);
  });

  it('业务层下发的 4K 像素不得被当作生成画布（否则直出 4096 会外推）', () => {
    const adapter = makeAdapter();
    const c = canvasOf(adapter, 'qwen-image-t2i', {
      aspectRatio: '16:9',
      resolution: '4k',
      width: 4096,
      height: 2304,
    });
    expect(Math.max(c.width, c.height)).toBe(2048);
  });

  it('2k 档：画布按声明取（Qwen 长边 2048），且**不触发超分工作流**', () => {
    const adapter = makeAdapter();
    const c = canvasOf(adapter, 'qwen-image-t2i', {
      aspectRatio: '16:9',
      resolution: '2k',
    });
    expect(Math.max(c.width, c.height)).toBe(2048);
    // 2k 档不走超分段：工作流仍应是生成段的默认工作流
    const out = adapter.transformRequest({
      modelId: 'qwen-image-t2i',
      taskType: 'image',
      operation: 'generate',
      input: { text: 'x' },
      parameters: { aspectRatio: '16:9', resolution: '2k' },
    });
    expect(out.workflow).toBe('qwen-image-t2i');
  });

  it('未声明 4K 工作流的变体（M4Max）：请求 4K 也不走 4K 画布分支（真降级）', () => {
    const adapter = makeAdapter();
    const c = canvasOf(adapter, 'qwen-image-t2i-m4max', {
      aspectRatio: '16:9',
      resolution: '4k',
    });
    // M4Max 声明 max_side=1024 ⇒ 画布不得大于 1024
    expect(Math.max(c.width, c.height)).toBeLessThanOrEqual(1024);
  });

  it('非 4K 档：行为与改动前一致（显式宽高被 max_side=1344 截断，既有行为）', () => {
    const adapter = makeAdapter();
    const c = canvasOf(adapter, 'qwen-image-t2i', {
      aspectRatio: '16:9',
      width: 2048,
      height: 1152,
    });
    // ComfyUI 图片链路的长边上限是 max_side=1344 ⇒ 2048×1152 被等比截断为 1344×768
    expect(c.width).toBe(1344);
    expect(c.height).toBe(768);
  });
});
