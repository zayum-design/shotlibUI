/**
 * MiniMax-H3-Image(文生图 / 以图编辑)接入契约(2026-11-11)
 *
 * MiniMax-H3-Image = MiniMax H3 的图片分支(33.1B DiT,开源权重),
 * 一个 checkpoint 同时覆盖文生图与以图编辑,**蒸馏到 6 步采样、无 CFG**
 * (引导固定为 1 → 没有 CFG 分支 → 不传负向提示词)。
 *
 * 本 spec 锁四类易复发的不变量:
 * ① 采样契约:6 步 / cfg 1 / euler / simple(模型自带 PDD sigma 网格,
 *    步数改了就掉出蒸馏网格)——写死在模板里,不吃业务侧 steps。
 * ② 模型文件:必须与服务器实际安装的一致(w4a8 扩散模型 + 复用的
 *    nvfp4_awq 文本编码器 + 图像 VAE),错了 ComfyUI 直接 400 拒绝。
 * ③ 语义键:编辑版靠 'load_image' 键触发参考图上传与注入
 *    (images.image_0),键名错了参考图静默丢失。
 * ④ 画布面积:模型按 ~4MP 面积调优(低于 4MP 效果差),而图片链路默认画布
 *    只有 ~0.5MP → 必须按画幅等比放大到目标面积,且边长对齐 32。
 */
import {
  injectWorkflow,
  randomSeed,
} from './comfyui-workflow';
import { loadWorkflowTemplate, scaleCanvasToMegapixels } from './comfyui-shared';
import {
  ComfyUIImageAdapter,
  rewritePictureAddressing,
  usesPictureTagAddressing,
} from './comfyui-image.adapter';

const modelJson = require('./model.json');

type VariantCfg = {
  id: string;
  type?: string;
  workflow?: string;
  enabled?: boolean;
  steps?: number;
  target_megapixels?: number;
  max_side?: number;
  supports?: Record<string, any>;
};

const VARIANTS: VariantCfg[] = (modelJson?.variants || []) as VariantCfg[];
const T2I_ID = 'minimax-h3-image-t2i';
const EDIT_ID = 'minimax-h3-image-edit';

/** 1 MP = 1024×1024 像素(官方模板 4MP → 2048×2048) */
const MP = 1024 * 1024;

describe('MiniMax-H3-Image 工作流模板契约', () => {
  const t2i = loadWorkflowTemplate('minimax-h3-image-t2i');
  const edit = loadWorkflowTemplate('minimax-h3-image-edit');

  it('条件节点为 MiniMaxH3ImageConditioning(输出 CONDITIONING + LATENT)', () => {
    expect(t2i['conditioning'].class_type).toBe('MiniMaxH3ImageConditioning');
    expect(edit['conditioning'].class_type).toBe('MiniMaxH3ImageConditioning');
    // 采样用的 latent 来自条件节点(文生图时它直接产出空 latent)
    expect(t2i['sample'].inputs.latent_image).toEqual(['conditioning', 1]);
    expect(edit['sample'].inputs.latent_image).toEqual(['conditioning', 1]);
  });

  it('六步蒸馏采样契约:6 步 / cfg 1 / euler / simple / denoise 1', () => {
    for (const tpl of [t2i, edit]) {
      const s = tpl['sample'];
      expect(s.class_type).toBe('KSampler');
      expect(s.inputs.steps).toBe(6);
      expect(s.inputs.cfg).toBe(1);
      expect(s.inputs.sampler_name).toBe('euler');
      expect(s.inputs.scheduler).toBe('simple');
      expect(s.inputs.denoise).toBe(1);
      // 负向条件 = 正向置零(无 CFG 分支,不传负向提示词)
      expect(tpl['negative'].class_type).toBe('ConditioningZeroOut');
      expect(tpl['negative'].inputs.conditioning).toEqual(['conditioning', 0]);
    }
  });

  it('步数写死在模板里(不吃业务侧 steps——改了就掉出蒸馏网格)', () => {
    for (const tpl of [t2i, edit]) {
      const usesSteps = Object.values(tpl).some((n) =>
        Object.values(n?.inputs || {}).some((v) => v === '__STEPS__'),
      );
      expect(usesSteps).toBe(false);
    }
  });

  it('模型文件与服务器实际安装的一致(w4a8 扩散模型 + nvfp4_awq 文本编码器 + 图像 VAE)', () => {
    for (const tpl of [t2i, edit]) {
      expect(tpl['unet'].inputs.unet_name).toBe(
        'minimax_h3_image_pruned_w4a8.safetensors',
      );
      expect(tpl['clip'].inputs.clip_name).toBe(
        'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
      );
      expect(tpl['clip'].inputs.type).toBe('minimax');
      expect(tpl['vae'].inputs.vae_name).toBe(
        'minimax_h3_image_vae_fp16.safetensors',
      );
    }
  });

  it('编辑版才有参考图(load_image 语义键 + images.image_0 连线)', () => {
    // 文生图版不带参考图
    expect(t2i['load_image']).toBeUndefined();
    expect(t2i['conditioning'].inputs['images.image_0']).toBeUndefined();
    // 编辑版:LoadImage 节点 + 接到条件节点的 images.image_0(autogrow 点分键,**0 基**)
    // 0 基是上游槽位名(image_0/image_1…),与视频链路 ref_images.ref_image_0 同口径;
    // 用 1 基服务端能跑但界面按槽位名渲染会整体错位一格(图片节点看着没连上)。
    expect(edit['load_image'].class_type).toBe('LoadImage');
    expect(edit['load_image'].inputs.image).toBe('__IMAGE_1__');
    expect(edit['conditioning'].inputs['images.image_0']).toEqual([
      'load_image',
      0,
    ]);
  });

  it('产物经 VAEDecode → SaveImage(单张产物,不产生第二张图)', () => {
    for (const tpl of [t2i, edit]) {
      expect(tpl['decode'].class_type).toBe('VAEDecode');
      expect(tpl['decode'].inputs.vae).toEqual(['vae', 0]);
      expect(tpl['save'].class_type).toBe('SaveImage');
      expect(tpl['save'].inputs.images).toEqual(['decode', 0]);
      const saveCount = Object.values(tpl).filter(
        (n) => n.class_type === 'SaveImage',
      ).length;
      expect(saveCount).toBe(1);
    }
  });
});

describe('MiniMax-H3-Image 模板注入(占位符→实参)', () => {
  it('文生图:注入后无残留占位符,数值保持数字类型', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('minimax-h3-image-t2i'), {
      prompt: 'a plush fox floating above a summer meadow',
      width: 2720,
      height: 1536,
      seed: 42,
    });
    expect(wf['conditioning'].inputs.prompt).toBe(
      'a plush fox floating above a summer meadow',
    );
    expect(wf['conditioning'].inputs.width).toBe(2720);
    expect(wf['conditioning'].inputs.height).toBe(1536);
    expect(wf['sample'].inputs.seed).toBe(42);
    // 未提供的占位符必须残留报错(防止把字面量当参数提交)
    expect(() =>
      injectWorkflow(loadWorkflowTemplate('minimax-h3-image-edit'), {
        prompt: 'x',
        width: 2048,
        height: 2048,
        seed: 1,
      }),
    ).toThrow();
  });

  it('以图编辑:参考图文件名注入 load_image', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('minimax-h3-image-edit'), {
      prompt: '把黄色出租车换成粉色冰淇淋车',
      width: 2048,
      height: 2048,
      seed: 7,
      images: { IMAGE_1: 'shotlib_ref_1.png' },
    });
    expect(wf['load_image'].inputs.image).toBe('shotlib_ref_1.png');
    expect(wf['conditioning'].inputs['images.image_0']).toEqual([
      'load_image',
      0,
    ]);
  });
});

describe('MiniMax-H3-Image 变体声明(model.json)', () => {
  const t2i = VARIANTS.find((v) => v.id === T2I_ID);
  const edit = VARIANTS.find((v) => v.id === EDIT_ID);

  it('两个变体存在、启用、类型为 image', () => {
    for (const v of [t2i, edit]) {
      expect(v).toBeDefined();
      expect(v!.enabled).not.toBe(false);
      expect(v!.type).toBe('image');
    }
    expect(t2i!.workflow).toBe('minimax-h3-image-t2i');
    expect(edit!.workflow).toBe('minimax-h3-image-edit');
  });

  it('声明 6 步与 4MP 目标面积(采样/画布契约在 model.json 可见)', () => {
    for (const v of [t2i, edit]) {
      expect(v!.steps).toBe(6);
      expect(v!.target_megapixels).toBe(4);
    }
  });

  it('能力位:文生图版只做文生图,编辑版只做以图编辑', () => {
    expect(t2i!.supports?.text_to_image).toBe(true);
    expect(t2i!.supports?.image_to_image).toBe(false);
    expect(edit!.supports?.text_to_image).toBe(false);
    expect(edit!.supports?.image_to_image).toBe(true);
    // 官方契约:无 CFG → 不支持负向提示词
    for (const v of [t2i, edit]) {
      expect(v!.supports?.negative_prompt).toBe(false);
      expect(v!.supports?.seed).toBe(true);
    }
  });

  it('其余图片变体不声明 target_megapixels(非目标路径零改动)', () => {
    for (const v of VARIANTS) {
      if (v.id === T2I_ID || v.id === EDIT_ID) continue;
      expect(v.target_megapixels).toBeUndefined();
    }
  });
});

describe('MiniMax-H3-Image 参考图寻址(<Picture N> 标签)', () => {
  const editTpl = loadWorkflowTemplate('minimax-h3-image-edit');
  const t2iTpl = loadWorkflowTemplate('minimax-h3-image-t2i');

  /** 业务层(公共层)实际产出的参考图说明:中文序号「图1」 */
  const BUSINESS_NOTE =
    '参考图说明：图1为该角色的头像，人物的头部轮廓、脸型、发型与体型比例必须与图1保持一致' +
    '（用于区分不同角色的头部特征）；但人物面部一律做无脸处理。';

  it('以图编辑工作流按 <Picture N> 寻址(有 images.image_N 槽位)', () => {
    expect(usesPictureTagAddressing(editTpl)).toBe(true);
  });

  it('文生图工作流没有参考图槽位 → 不按 <Picture N> 寻址', () => {
    expect(usesPictureTagAddressing(t2iTpl)).toBe(false);
  });

  it('业务层中文序号「图1」改写成 <Picture 1>(参考图在提示词里被点名)', () => {
    const out = rewritePictureAddressing(BUSINESS_NOTE, editTpl);
    expect(out).toContain('<Picture 1>为该角色的头像');
    expect(out).toContain('与<Picture 1>保持一致');
    // 不得残留中文序号(残留 = 模型寻址不到参考图)
    expect(out).not.toMatch(/图\s*1/);
  });

  it('提示词完全没提参考图 → 补上游默认编辑指令 Edit <Picture 1>.', () => {
    const out = rewritePictureAddressing(
      '正面面部特写，必须纯白背景，大头照风格。',
      editTpl,
    );
    expect(out.startsWith('Edit <Picture 1>. ')).toBe(true);
    expect(out).toContain('正面面部特写，必须纯白背景，大头照风格。');
  });

  it('已含 <Picture N> 的提示词不被重复改写(幂等)', () => {
    const p = '以 <Picture 1> 为参考，人物的头部轮廓必须与参考图保持一致。';
    expect(rewritePictureAddressing(p, editTpl)).toBe(p);
  });

  it('方括号写法 [图片1] 也转成 <Picture 1>(与视频链路同口径)', () => {
    const out = rewritePictureAddressing(
      '参考 [图片1] 的服装生成三视图。',
      editTpl,
    );
    expect(out).toBe('参考 <Picture 1> 的服装生成三视图。');
  });

  it('序号超出实际挂载张数 → 不改写(不造悬空的 <Picture N>)', () => {
    const out = rewritePictureAddressing('参考图说明：图1与图2。', editTpl, 1);
    expect(out).toContain('<Picture 1>');
    expect(out).not.toContain('<Picture 2>');
    expect(out).toContain('图2');
  });

  it('非目标路径逐字节不变:Qwen-Image-Edit(自然语言「图1」不动)', () => {
    const p = '参考图说明：图1为该角色的头像。';
    expect(rewritePictureAddressing(p, loadWorkflowTemplate('qwen-image-edit'))).toBe(p);
  });

  it('非目标路径逐字节不变:H3 文生图工作流', () => {
    const p = '参考图说明：图1为该角色的头像。';
    expect(rewritePictureAddressing(p, t2iTpl)).toBe(p);
  });
});

describe('画布面积换算(scaleCanvasToMegapixels)', () => {
  it('放大到目标面积,边长对齐 32', () => {
    const r = scaleCanvasToMegapixels({ width: 960, height: 544 }, 4);
    expect(r.width % 32).toBe(0);
    expect(r.height % 32).toBe(0);
    const mp = (r.width * r.height) / MP;
    expect(mp).toBeGreaterThan(3.9);
    expect(mp).toBeLessThan(4.1);
  });

  it('保持画幅比例(16:9 放大后仍是 16:9)', () => {
    const r = scaleCanvasToMegapixels({ width: 960, height: 544 }, 4);
    expect(r.width / r.height).toBeCloseTo(960 / 544, 1);
  });

  it('1:1 基础画布 → 恰好 2048×2048(与官方模板 4MP 默认一致)', () => {
    const r = scaleCanvasToMegapixels({ width: 832, height: 832 }, 4);
    expect(r).toEqual({ width: 2048, height: 2048 });
  });

  it('未声明/非法目标面积时原样返回(零行为变化)', () => {
    const base = { width: 960, height: 544 };
    expect(scaleCanvasToMegapixels(base, 0)).toEqual(base);
    expect(scaleCanvasToMegapixels(base, NaN)).toEqual(base);
  });
});

describe('图片适配器画布(变体声明驱动)', () => {
  let adapter: ComfyUIImageAdapter;

  beforeAll(async () => {
    adapter = new ComfyUIImageAdapter();
    await adapter.initialize();
  });

  const request = (modelId: string, aspectRatio: string) =>
    ({
      modelId,
      taskType: 'image',
      operation: 'generate',
      input: { text: '测试提示词' },
      parameters: { aspectRatio },
    }) as any;

  it('H3-Image 文生图:16:9 → ~4MP 画布(不是默认的 960×544)', () => {
    const out: any = adapter.transformRequest(request(T2I_ID, '16:9'));
    expect(out.width).toBe(2720);
    expect(out.height).toBe(1536);
    expect(out.width * out.height).toBeGreaterThan(4 * MP * 0.95);
  });

  it('H3-Image 以图编辑:1:1 → 2048×2048', () => {
    const out: any = adapter.transformRequest(request(EDIT_ID, '1:1'));
    expect(out.width).toBe(2048);
    expect(out.height).toBe(2048);
  });

  it('Qwen-Image 既有变体画布逐字节不变(非目标路径零回归)', () => {
    const out: any = adapter.transformRequest(
      request('qwen-image-t2i', '16:9'),
    );
    expect(out.width).toBe(960);
    expect(out.height).toBe(544);
  });
});
