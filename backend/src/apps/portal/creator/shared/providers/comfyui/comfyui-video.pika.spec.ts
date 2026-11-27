/**
 * Pika H3 Flex(参考生视频)接入契约(2026-11-11)
 *
 * Pika 是 MiniMax-H3 底模上的后训练适配器(服务器上装的是 LoRA:
 * pika_h3_flex_ref2va_v1_bf16 / pika_h3_flex_fl2va_v1_bf16),
 * 官方把 50 步蒸馏到 6 步,一次采样同时出画面 + 立体声。
 *
 * 本 spec 锁四类易复发的不变量:
 * ① 帧数公式:Pika 官方是「**向上**取整到 17k+5 网格」,与 H3 标准版的
 *    「就近取整 + 夹训练区间」不同(6 秒:标准版 141 帧 vs Pika 158 帧),
 *    两套混用会让同一时长出片长度对不上官方基线。
 * ② 采样契约:六步蒸馏要求 lcm 采样器 + 官方 ManualSigmas 噪声表 +
 *    strength_model=1.0 的 LoRA,且**不能**沿用 H3 老路径
 *    (MiniMaxH3SigmaShift + BasicScheduler)——叠加 turbo/lightning 会崩。
 * ③ 模板语义键:适配器靠 'r2v' 键识别参考生视频模板(注入 ref_images 槽位),
 *    键名错了参考图就静默丢失(不进采样条件)。
 * ④ 变体声明:length_mode / canvas / duration 下限任一写错,都会让 Pika
 *    悄悄走回 H3 标准版的换算与画布。
 */
import {
  injectWorkflow,
  secondsToH3Length,
  secondsToPikaFlexLength,
} from './comfyui-workflow';
import { loadWorkflowTemplate } from './comfyui-shared';
import { ComfyUIVideoAdapter } from './comfyui-video.adapter';

const modelJson = require('./model.json');

type VariantCfg = {
  id: string;
  name?: string;
  type?: string;
  workflow?: string;
  enabled?: boolean;
  length_mode?: string;
  steps?: number;
  duration?: { min?: number; max?: number; default?: number };
  canvas?: { short_edge_by_resolution?: Record<string, number> };
  supports?: Record<string, any>;
};

const VARIANTS: VariantCfg[] = (modelJson?.variants || []) as VariantCfg[];
const PIKA_ID = 'pika-h3-flex-r2v';
const PIKA_FL2V_ID = 'pika-h3-flex-fl2v';
/**
 * Pika 家族(底模 = MiniMax-H3 + Pika H3 Flex 适配器)白名单。
 *
 * 4K 优化高清版(pika-h3-flex-r2v-4k)也是 Pika 家族:它只在生成之后接一段
 * RelayVSR 超分,底模/采样契约/帧数公式与标准版**完全一致**,故同样需要
 * length_mode=pika_flex(向上取整到 17k+5 网格)。
 *
 * 三个 Sage 加速版同理:工作流与标准版**逐字节相同**(sage 只换 attention 后端),
 * 帧数公式必须一致,否则同一个时长在标准版与 sage 版会出不同长度的片子。
 */
const PIKA_FAMILY_IDS = [
  PIKA_ID,
  PIKA_FL2V_ID,
  'pika-h3-flex-r2v-4k',
  'pika-h3-flex-r2v-sage',
  'pika-h3-flex-fl2v-sage',
  'pika-h3-flex-r2v-4k-sage',
  // 4K 保真路线(RTX VSR):同样只换超分实现,底模/采样契约/帧数公式不变
  'pika-h3-flex-r2v-4k-rt',
];

describe('Pika H3 Flex 帧数公式(官方:向上取整到 17k+5 网格)', () => {
  it('官方默认:5 秒 → 124 帧', () => {
    expect(secondsToPikaFlexLength(5)).toBe(124);
  });

  it('15 秒 → 362 帧(H3 训练上限)', () => {
    expect(secondsToPikaFlexLength(15)).toBe(362);
  });

  it('5~15 秒恒落在 17k+5 网格与训练区间内', () => {
    for (let s = 5; s <= 15; s += 0.5) {
      const len = secondsToPikaFlexLength(s);
      expect((len - 5) % 17).toBe(0);
      expect(len).toBeGreaterThanOrEqual(124);
      expect(len).toBeLessThanOrEqual(362);
    }
  });

  it('向上取整:帧数不小于秒数对应的原始帧数(官方公式语义)', () => {
    for (let s = 5; s <= 15; s += 0.1) {
      expect(secondsToPikaFlexLength(s)).toBeGreaterThanOrEqual(
        Math.round(s * 24),
      );
    }
  });

  it('与 H3 标准版取整方向不同(6 秒:158 vs 141)——两套不可混用', () => {
    expect(secondsToPikaFlexLength(6)).toBe(158);
    expect(secondsToH3Length(6)).toBe(141);
  });
});

describe('Pika H3 Flex 工作流模板契约', () => {
  const tpl = loadWorkflowTemplate('pika-h3-flex-r2v');

  it("r2v 节点存在且为 MiniMaxH3ReferenceToVideo(适配器靠 'r2v' 键注入参考图)", () => {
    expect(tpl['r2v']).toBeDefined();
    expect(tpl['r2v'].class_type).toBe('MiniMaxH3ReferenceToVideo');
  });

  it('挂 Pika 官方 LoRA 适配器(强度 1.0)', () => {
    const lora = tpl['lora'];
    expect(lora.class_type).toBe('LoraLoaderModelOnly');
    expect(lora.inputs.lora_name).toBe('pika_h3_flex_ref2va_v1_bf16.safetensors');
    expect(lora.inputs.strength_model).toBe(1.0);
    expect(lora.inputs.model).toEqual(['unet', 0]);
  });

  it('六步蒸馏采样契约:lcm 采样器 + 官方 ManualSigmas 噪声表', () => {
    expect(tpl['sampler_select'].class_type).toBe('KSamplerSelect');
    expect(tpl['sampler_select'].inputs.sampler_name).toBe('lcm');
    expect(tpl['sigmas'].class_type).toBe('ManualSigmas');
    expect(tpl['sigmas'].inputs.sigmas).toBe(
      '1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0',
    );
    // 噪声表必须是 6 步(7 个 sigma:起始 1.0 + 结束 0.0)
    expect(String(tpl['sigmas'].inputs.sigmas).split(',')).toHaveLength(7);
  });

  it('不使用 H3 老路径(官方 Flex 路径无 SigmaShift / BasicScheduler)', () => {
    const classTypes = Object.values(tpl).map((n) => n.class_type);
    expect(classTypes).not.toContain('MiniMaxH3SigmaShift');
    expect(classTypes).not.toContain('BasicScheduler');
  });

  it('guider 接的是 LoRA 之后的模型(适配器叠 LoRA 后再采样)', () => {
    expect(tpl['guider'].class_type).toBe('BasicGuider');
    expect(tpl['guider'].inputs.model).toEqual(['lora', 0]);
    expect(tpl['guider'].inputs.conditioning).toEqual(['r2v', 0]);
  });

  it('视频与音频来自同一次采样(音画天然对齐)', () => {
    expect(tpl['decode'].inputs.samples).toEqual(['sample', 0]);
    expect(tpl['decode_audio'].inputs.samples).toEqual(['sample', 0]);
    expect(tpl['create_video'].inputs.audio).toEqual(['decode_audio', 0]);
    expect(tpl['create_video'].inputs.images).toEqual(['decode', 0]);
  });

  it('引用的权重文件与服务器实际安装的一致', () => {
    expect(tpl['unet'].inputs.unet_name).toBe(
      'minimax_h3_ref2va_pruned_int8_convrot.safetensors',
    );
    expect(tpl['vae'].inputs.vae_name).toBe(
      'minimax_h3_video_vae_int8_convrot.safetensors',
    );
    expect(tpl['audio_vae'].inputs.vae_name).toBe(
      'minimax_h3_audio_vae_fp32.safetensors',
    );
    expect(tpl['clip'].inputs.clip_name).toBe(
      'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
    );
  });

  it('固定步数模板不消费 __STEPS__(步数写死在噪声表里)', () => {
    const usesSteps = Object.values(tpl).some((n) =>
      Object.values(n?.inputs || {}).some((v) => v === '__STEPS__'),
    );
    expect(usesSteps).toBe(false);
  });
});

describe('Pika 模板注入(占位符→实参)', () => {
  it('注入后无残留占位符,数值型参数保持数字类型', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('pika-h3-flex-r2v'), {
      prompt: 'subject_definitions:\n<Subject 1> is the pilot in <Picture 1>.',
      width: 1344,
      height: 768,
      length: 124,
      seed: 42,
    });
    expect(wf['r2v'].inputs.prompt).toBe(
      'subject_definitions:\n<Subject 1> is the pilot in <Picture 1>.',
    );
    expect(wf['r2v'].inputs.width).toBe(1344);
    expect(wf['r2v'].inputs.height).toBe(768);
    expect(wf['r2v'].inputs.length).toBe(124);
    expect(wf['noise'].inputs.noise_seed).toBe(42);
    // 噪声表不得被当成占位符误伤
    expect(wf['sigmas'].inputs.sigmas).toContain('0.333333');
  });
});

describe('Pika H3 Flex 首尾帧(FL2VA)工作流模板契约', () => {
  const tpl = loadWorkflowTemplate('pika-h3-flex-fl2v');

  it('首尾帧两节点语义键齐全(适配器靠 load_first 触发上传与注入)', () => {
    expect(tpl['load_first']?.class_type).toBe('LoadImage');
    expect(tpl['load_last']?.class_type).toBe('LoadImage');
    expect(tpl['load_first'].inputs.image).toBe('__IMAGE_FIRST__');
    expect(tpl['load_last'].inputs.image).toBe('__IMAGE_LAST__');
  });

  it('首尾帧节点接进 i2v(MiniMaxH3ImageToVideo)', () => {
    expect(tpl['i2v'].class_type).toBe('MiniMaxH3ImageToVideo');
    expect(tpl['i2v'].inputs.first_frame).toEqual(['load_first', 0]);
    expect(tpl['i2v'].inputs.last_frame).toEqual(['load_last', 0]);
  });

  it('不含 r2v 节点(首尾帧与参考生视频不可混在一个模板里)', () => {
    expect(tpl['r2v']).toBeUndefined();
  });

  it('挂 Pika 官方 FL2VA LoRA 适配器(强度 1.0)与 fl2va 底模', () => {
    expect(tpl['lora'].class_type).toBe('LoraLoaderModelOnly');
    expect(tpl['lora'].inputs.lora_name).toBe('pika_h3_flex_fl2va_v1_bf16.safetensors');
    expect(tpl['lora'].inputs.strength_model).toBe(1.0);
    expect(tpl['unet'].inputs.unet_name).toBe(
      'minimax_h3_fl2va_pruned_int8_convrot.safetensors',
    );
  });

  it('六步蒸馏采样契约与参考生视频同款(lcm + 官方噪声表,无 H3 老路径)', () => {
    expect(tpl['sampler_select'].inputs.sampler_name).toBe('lcm');
    expect(tpl['sigmas'].inputs.sigmas).toBe(
      '1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0',
    );
    const classTypes = Object.values(tpl).map((n) => n.class_type);
    expect(classTypes).not.toContain('MiniMaxH3SigmaShift');
    expect(classTypes).not.toContain('BasicScheduler');
    expect(tpl['guider'].inputs.model).toEqual(['lora', 0]);
  });

  it('注入首尾帧文件名后无残留占位符', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('pika-h3-flex-fl2v'), {
      prompt: 'How the reference pictures align with the target video — ...',
      width: 1344,
      height: 768,
      length: 124,
      seed: 7,
      images: { IMAGE_FIRST: 'first.png', IMAGE_LAST: 'last.png' },
    });
    expect(wf['load_first'].inputs.image).toBe('first.png');
    expect(wf['load_last'].inputs.image).toBe('last.png');
    expect(wf['i2v'].inputs.width).toBe(1344);
    expect(wf['i2v'].inputs.length).toBe(124);
  });
});

describe('Pika 变体声明(model.json)', () => {
  const variant = VARIANTS.find((v) => v.id === PIKA_ID);
  const fl2vVariant = VARIANTS.find((v) => v.id === PIKA_FL2V_ID);

  it('变体存在、启用、指向 pika 工作流模板', () => {
    expect(variant).toBeDefined();
    expect(variant!.enabled).not.toBe(false);
    expect(variant!.workflow).toBe('pika-h3-flex-r2v');
    expect(variant!.type).toBe('video');
  });

  it('length_mode = pika_flex(帧数换算走官方公式)', () => {
    expect(variant!.length_mode).toBe('pika_flex');
  });

  it('画布三档齐全,且缺省档为 720p(未传分辨率时兜底到官方画布)', () => {
    const map = variant!.canvas?.short_edge_by_resolution;
    expect(map).toBeDefined();
    expect(Object.keys(map!)).toEqual(['720p', '1080p', '480p']);
    expect(map!['720p']).toBe(768); // H3 原生短边 = 官方模板 1344×768
    expect(map!['480p']).toBe(480);
    expect(map!['1080p']).toBe(1088);
  });

  it('时长下限 5 秒(帧数不越 H3 训练区间 124~362)', () => {
    expect(variant!.duration?.min).toBe(5);
    expect(secondsToPikaFlexLength(variant!.duration!.min!)).toBeGreaterThanOrEqual(
      124,
    );
    expect(
      secondsToPikaFlexLength(variant!.duration!.max!),
    ).toBeLessThanOrEqual(362);
  });

  it('参考媒体上限与 H3 同口径(同节点同硬上限)', () => {
    const h3r2v = VARIANTS.find((v) => v.id === 'minimax-h3-r2v');
    expect(variant!.supports?.reference_image).toBe(true);
    expect(variant!.supports?.reference_image_max_count).toBe(
      h3r2v!.supports?.reference_image_max_count,
    );
    expect(variant!.supports?.reference_video).toBe(true);
    expect(variant!.supports?.reference_video_max_count).toBe(
      h3r2v!.supports?.reference_video_max_count,
    );
  });

  it('其余变体一律不声明 length_mode(非目标路径零改动)', () => {
    for (const v of VARIANTS) {
      if (PIKA_FAMILY_IDS.includes(v.id)) continue;
      expect(v.length_mode).toBeUndefined();
    }
  });
});

describe('Pika 首尾帧变体声明(model.json)', () => {
  const fl2v = VARIANTS.find((v) => v.id === PIKA_FL2V_ID);

  it('变体存在、启用、指向 pika 首尾帧工作流模板', () => {
    expect(fl2v).toBeDefined();
    expect(fl2v!.enabled).not.toBe(false);
    expect(fl2v!.workflow).toBe('pika-h3-flex-fl2v');
    expect(fl2v!.type).toBe('video');
  });

  it('length_mode = pika_flex(帧数换算走官方公式)', () => {
    expect(fl2v!.length_mode).toBe('pika_flex');
  });

  it('画布三档齐全,且缺省档为 720p(未传分辨率时兜底到官方画布)', () => {
    const map = fl2v!.canvas?.short_edge_by_resolution;
    expect(map).toBeDefined();
    expect(Object.keys(map!)).toEqual(['720p', '1080p', '480p']);
    expect(map!['720p']).toBe(768);
  });

  it('时长下限 5 秒(帧数不越 H3 训练区间 124~362)', () => {
    expect(fl2v!.duration?.min).toBe(5);
    expect(
      secondsToPikaFlexLength(fl2v!.duration!.min!),
    ).toBeGreaterThanOrEqual(124);
    expect(
      secondsToPikaFlexLength(fl2v!.duration!.max!),
    ).toBeLessThanOrEqual(362);
  });

  it('能力位与既有 H3 首尾帧变体同口径(首尾帧族,不混参考图)', () => {
    const h3Fl2v = VARIANTS.find((v) => v.id === 'minimax-h3-fl2v');
    expect(fl2v!.supports?.first_last_frame).toBe(
      h3Fl2v!.supports?.first_last_frame,
    );
    expect(fl2v!.supports?.reference_image).toBe(
      h3Fl2v!.supports?.reference_image,
    );
    expect(fl2v!.supports?.context_ir).toBe(true);
  });
});

describe('适配器按变体选帧数与画布(端到端口径)', () => {
  let adapter: ComfyUIVideoAdapter;

  beforeAll(async () => {
    adapter = new ComfyUIVideoAdapter();
    await adapter.initialize();
  });

  const request = (modelId: string, duration: number, resolution: string) =>
    ({
      modelId,
      taskType: 'video',
      operation: 'text_to_video',
      input: { text: '测试提示词' },
      parameters: { duration, resolution, ratio: '16:9' },
    }) as any;

  it('Pika 变体:6 秒 → 158 帧;720p → 1344×768(官方画布)', () => {
    const out: any = adapter.transformRequest(
      request(PIKA_ID, 6, '720p'),
    );
    expect(out.length).toBe(158);
    expect(out.width).toBe(1344);
    expect(out.height).toBe(768);
  });

  it('H3 标准版变体逐字节不变:6 秒 → 141 帧;720p → 1248×704', () => {
    const out: any = adapter.transformRequest(
      request('minimax-h3-r2v', 6, '720p'),
    );
    expect(out.length).toBe(141);
    expect(out.width).toBe(1248);
    expect(out.height).toBe(704);
  });

  it('Pika 变体 480p → 短边 480(不回落成 720p 画布)', () => {
    const out: any = adapter.transformRequest(
      request(PIKA_ID, 5, '480p'),
    );
    expect(out.length).toBe(124);
    expect(Math.min(out.width, out.height)).toBe(480);
  });

  it('Pika 首尾帧变体:6 秒 → 158 帧;720p → 1344×768', () => {
    const out: any = adapter.transformRequest(
      request(PIKA_FL2V_ID, 6, '720p'),
    );
    expect(out.length).toBe(158);
    expect(out.width).toBe(1344);
    expect(out.height).toBe(768);
  });

  it('Pika 变体 480p → 短边 480(16:9 得 832×480,不是 720p 画布)', () => {
    const out: any = adapter.transformRequest(
      request(PIKA_ID, 5, '480p'),
    );
    expect(Math.min(out.width, out.height)).toBe(480);
    expect(out.width).toBe(832);
    expect(out.height).toBe(480);
  });

  it('请求未带分辨率时不得落到 720p 画布(2026-11-11 实测事故)', () => {
    // 事故:前端分辨率是显示兜底(未回写片段)→ 请求不带 resolution
    // → 画布按 canvas map 首键(720p)出片 → 用户选 480p 却出 720p
    const out: any = adapter.transformRequest(
      request(PIKA_ID, 5, ''),
    );
    expect(Math.min(out.width, out.height)).toBeLessThan(768);
  });

  it('高清版变体未带分辨率仍走原生画布(短边 768,既有行为不变)', () => {
    const out: any = adapter.transformRequest(
      request('minimax-h3-r2v-hd', 5, ''),
    );
    expect(Math.min(out.width, out.height)).toBe(768);
  });
});
