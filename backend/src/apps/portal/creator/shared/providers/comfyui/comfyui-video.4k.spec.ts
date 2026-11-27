/**
 * ComfyUI 4K 超分变体契约(2026-11-22)
 *
 * 背景:服务器(shotlib 的 COMFYUI_BASE_URL 那台)已装 Comfyui-Relay-VSR 社区包
 * (ComfyUI 0.45.2 / RTX 4090 48GB),实测 2x 超分锐度约为普通放大的 3.7~4.2 倍、
 * 高频能量恢复到原片 70%~89%、音频逐比特保留。
 *
 * 「4k」档的语义是**最终交付分辨率**,不是生成画布分辨率:
 *   生成画布按 1080p 档取(1920×1088,H3 训练长边上限)→ RelayVSR 2x → 3840×2176。
 * H3 直接出 4K 会外推出训练分布(远景人脸糊),故走「先低清后超分」。
 *
 * 本 spec 锁五类易复发的不变量:
 * ① 档位语义:'4k' 的层级是 2160(不是 parseInt('4k')=NaN→0,否则档位回退
 *    会把 4k 排到 480p 之下、选错工作流);
 * ② 生成基线:4k 档画布必须落在 1080p 档(超分**前**的尺寸),不能按 4k 直出;
 * ③ 工作流按档位切换:只有 4k 档走「生成 + RelayVSR」串联工作流,
 *    其余档位走原 Pika 直出工作流(不能给普通档也挂上超分);
 * ④ 串联工作流结构:超分节点接 VIDEO(create_video 输出)、bundle/sr_ratio 配对
 *    (x2 权重只能 sr_ratio=2),且**只保留一个输出节点**(留 save_video 会同时
 *    产出低清与 4K 两个视频 → 前端占位出现 2 个视频,历史上踩过);
 * ⑤ 占位符必须全部被替换(残留会在提交时被服务端拒)。
 */
import { injectWorkflow } from './comfyui-workflow';
import * as fs from 'fs';
import * as path from 'path';
import {
  findVariant,
  loadWorkflowTemplate,
  pickVariantWorkflowKey,
  RESOLUTION_UPSCALE_4K,
  resolveGenerationBaseResolution,
  resolutionLevel,
  resolveRtxTargetSize,
  resolveVariantWorkflow,
  resolveUpscaleTargetWidth,
} from './comfyui-shared';
import { ComfyUIVideoAdapter } from './comfyui-video.adapter';

const modelJson = require('./model.json');

const VARIANTS: any[] = modelJson?.variants || [];
const VARIANT_4K_ID = 'pika-h3-flex-r2v-4k';
const WORKFLOW_4K = 'pika-h3-flex-r2v-4k';

const variant4k = VARIANTS.find((v) => v.id === VARIANT_4K_ID);

describe('4K 变体声明(model.json)', () => {
  it('变体存在且启用,是视频类型', () => {
    expect(variant4k).toBeDefined();
    expect(variant4k.enabled).toBe(true);
    expect(variant4k.type).toBe('video');
  });

  it('Pika 家族帧数公式(向上取整到 17k+5 网格)', () => {
    expect(variant4k.length_mode).toBe('pika_flex');
  });

  it('交付档位含 4k,生成基线档 1080p 的短边画布声明齐全', () => {
    expect(variant4k.supports.resolutions).toContain(RESOLUTION_UPSCALE_4K);
    expect(variant4k.supports.max_resolution).toBe('3840x2176');
    const map = variant4k.canvas.short_edge_by_resolution;
    expect(map['1080p']).toBe(1088); // 生成基线档 = H3 长边上限
    expect(map['720p']).toBe(768);
  });

  it('4k 档指向串联工作流,默认档仍走 Pika 直出工作流', () => {
    expect(variant4k.workflow_by_resolution['4k']).toBe(WORKFLOW_4K);
    expect(variant4k.workflow).toBe('pika-h3-flex-r2v');
  });
});

describe('4k 档位语义', () => {
  it("resolutionLevel('4k') = 2160(档位排序必须高于 1080p)", () => {
    expect(resolutionLevel('4k')).toBe(2160);
    expect(resolutionLevel('4k')).toBeGreaterThan(resolutionLevel('1080p'));
    // 非 4k 档与 parseInt 口径一致(既有档位行为零变化)
    expect(resolutionLevel('1080p')).toBe(1080);
    expect(resolutionLevel('720p')).toBe(720);
  });

  it('生成基线:4k → 1080p,其余档位原样', () => {
    expect(resolveGenerationBaseResolution('4k')).toBe('1080p');
    expect(resolveGenerationBaseResolution('1080p')).toBe('1080p');
    expect(resolveGenerationBaseResolution('720p')).toBe('720p');
  });

  it('工作流按档位选择:只有 4k 档切到串联工作流', () => {
    expect(pickVariantWorkflowKey(variant4k, '4k')).toBe(WORKFLOW_4K);
    expect(pickVariantWorkflowKey(variant4k, '1080p')).toBe('pika-h3-flex-r2v');
    expect(pickVariantWorkflowKey(variant4k, '720p')).toBe('pika-h3-flex-r2v');
    expect(pickVariantWorkflowKey(variant4k)).toBe('pika-h3-flex-r2v');
  });
});

describe('4K 串联工作流模板', () => {
  const params = {
    prompt: '一个女孩走在雨中的街道',
    width: 1920,
    height: 1088,
    length: 124,
    seed: 12345,
    // 4K 档由平台按画幅注入归一目标宽度(16:9 → 3840)
    upscaleWidth: 3840,
  };
  /** 不含 upscaleWidth 的参数(用于验证「未注入 → 残留占位符 → 提交前报错」) */
  const paramsWithoutUpscale = {
    prompt: params.prompt,
    width: params.width,
    height: params.height,
    length: params.length,
    seed: params.seed,
  };

  it('可被完整注入,不残留未替换占位符', () => {
    const wf = injectWorkflow(loadWorkflowTemplate(WORKFLOW_4K), params);
    expect(JSON.stringify(wf).match(/__[A-Z0-9_]+__/g)).toBeNull();
  });

  it('超分段接 VIDEO(create_video 输出),不是 IMAGE/LATENT', () => {
    const wf = injectWorkflow(loadWorkflowTemplate(WORKFLOW_4K), params);
    expect(wf['relayvsr_upscale'].inputs['video']).toEqual(['create_video', 0]);
    expect(wf['relayvsr_model'].class_type).toBe('RelayVSRModelLoader');
  });

  it('权重与倍率严格配对(x2 权重只能 sr_ratio=2)', () => {
    const wf = injectWorkflow(loadWorkflowTemplate(WORKFLOW_4K), params);
    expect(wf['relayvsr_model'].inputs['bundle']).toBe('RelayVSR_X2');
    expect(wf['relayvsr_upscale'].inputs['sr_ratio']).toBe(2);
    // 权重键名/倍率配对错会在运行时才报「x2 weights require 2」,此处提前锁死
    expect(wf['relayvsr_upscale'].inputs['model']).toEqual(['relayvsr_model', 0]);
  });

  it('超分参数对齐服务器实测最优值(2026-11-23 relayvsr 文档更新)', () => {
    const wf = injectWorkflow(loadWorkflowTemplate(WORKFLOW_4K), params);
    const up = wf['relayvsr_upscale'].inputs;
    // chunk_len 30 = 模型参考帧间隔 15 的倍数(24 不是 → 会产生时间接缝)
    expect(up['chunk_len']).toBe(30);
    expect(up['chunk_len'] % 15).toBe(0);
    expect(up['chunk_overlap']).toBe(4);
    // crf 16 / preset slow(实测最优档)
    expect(up['crf']).toBe(16.0);
    expect(up['preset']).toBe('slow');
    // 不分块:分块会重置流式状态 → 块边界接缝
    expect(up['spatial_grid_cols']).toBe(1);
    expect(up['spatial_grid_rows']).toBe(1);
  });

  it('upscale_width 由平台按画幅注入(不再是写死的 0)', () => {
    // 未注入 → 占位符残留 → injectWorkflow 直接抛错(提交前拦截,不会打到服务端)
    expect(() =>
      injectWorkflow(loadWorkflowTemplate(WORKFLOW_4K), paramsWithoutUpscale),
    ).toThrow(/UPSCALE_WIDTH/);
    // 注入后正常,且是数值(INT 类型,塞字符串会被 ComfyUI 校验拒绝)
    const wf = injectWorkflow(loadWorkflowTemplate(WORKFLOW_4K), params);
    expect(wf['relayvsr_upscale'].inputs['upscale_width']).toBe(3840);
    expect(typeof wf['relayvsr_upscale'].inputs['upscale_width']).toBe('number');
  });

  it('用的是社区包(自带 torch SDPA,不受 sage 影响);不能用原生 x4', () => {
    const wf = injectWorkflow(loadWorkflowTemplate(WORKFLOW_4K), params);
    expect(wf['relayvsr_upscale'].class_type).toBe('RelayVSRUpscaleStreaming');
    // 原生节点走 ComfyUI 的 Wan attention(未传 low_precision_attention=False)
    // → 开 sage 时参考 latent 被污染 → 远景脸糊成一片
    expect(wf['VSRDecode']).toBeUndefined();
    expect(wf['RelayVSRConditioning']).toBeUndefined();
  });

  it('只保留一个输出节点(不能同时产出低清与 4K,否则前端出现 2 个视频)', () => {
    const wf = injectWorkflow(loadWorkflowTemplate(WORKFLOW_4K), params);
    expect(wf['save_video']).toBeUndefined();
    // RelayVSR 社区节点自己是 output 节点(自己落盘),故工作流有且仅有它一个输出
    expect(wf['relayvsr_upscale'].class_type).toBe('RelayVSRUpscaleStreaming');
    expect(wf['create_video'].inputs['audio']).toEqual(['decode_audio', 0]);
  });

  it('普通档工作流不含任何超分节点(非目标路径零改动)', () => {
    const std = injectWorkflow(loadWorkflowTemplate('pika-h3-flex-r2v'), params);
    expect(std['relayvsr_upscale']).toBeUndefined();
    expect(std['relayvsr_model']).toBeUndefined();
    expect(std['save_video']).toBeDefined();
  });
});

describe('4K 交付宽度(RelayVSR upscale_width)', () => {
  it('16:9 → 3840(标准 UHD 宽),9:16 → 2176(竖屏 UHD)', () => {
    expect(resolveUpscaleTargetWidth(1920, 1088)).toBe(3840);
    expect(resolveUpscaleTargetWidth(1088, 1920)).toBe(2176);
  });

  it('21:9 也给到 3840 宽(像素量更小,不受上限影响)', () => {
    expect(resolveUpscaleTargetWidth(1920, 832)).toBe(3840);
  });

  it('4:3 / 1:1 受像素量上限保护(宽度略小于 3840,防显存爆)', () => {
    const w43 = resolveUpscaleTargetWidth(1456, 1088);
    expect(w43).toBeLessThan(3840);
    expect(w43).toBeGreaterThan(3600);
    const w11 = resolveUpscaleTargetWidth(1088, 1088);
    expect(w11).toBeLessThan(3840);
    expect(w11).toBeGreaterThan(3000);
  });

  it('归一宽恒为偶数(h264 要求宽高为偶)', () => {
    for (const [w, h] of [
      [1920, 1088],
      [1088, 1920],
      [1456, 1088],
      [1088, 1088],
      [1920, 832],
    ]) {
      expect(resolveUpscaleTargetWidth(w, h) % 2).toBe(0);
    }
  });

  it('非法尺寸兜底为横屏 4K 宽', () => {
    expect(resolveUpscaleTargetWidth(0, 0)).toBe(3840);
    expect(resolveUpscaleTargetWidth(-1, 100)).toBe(3840);
  });

  it('归一法 vs 倍率法:倍率法在 4:3/1:1 下达不到 4K 宽(这正是要归一的原因)', () => {
    // 倍率法(旧实现 upscale_width=0):宽×2
    expect(1456 * 2).toBeLessThan(3840);
    expect(1088 * 2).toBeLessThan(3840);
    // 归一法(新实现)
    expect(resolveUpscaleTargetWidth(1456, 1088)).toBeGreaterThanOrEqual(3600);
  });
});

describe('model.json 自愈(model.json 改了未重启后端也要能用)', () => {
  it('findVariant 传 type 才会重读 model.json(自愈开关)', () => {
    // 模拟「进程启动时的旧 variants 列表里没有新变体」
    const stale = VARIANTS.filter((v) => v.id !== 'pika-h3-flex-r2v-4k-rt');
    // 带 type → 自愈重读 model.json → 找到
    expect(findVariant(stale, 'pika-h3-flex-r2v-4k-rt', 'video')).toBeDefined();
    // 不带 type → 不自愈 → 找不到(这正是 2026-11-23 复审发现的那个 bug 的机理)
    expect(findVariant(stale, 'pika-h3-flex-r2v-4k-rt')).toBeUndefined();
  });

  it('resolveVariantWorkflow 传 type+resolution 时能自愈取到新变体的工作流', () => {
    const stale = VARIANTS.filter((v) => v.id !== 'pika-h3-flex-r2v-4k-rt');
    const found = resolveVariantWorkflow(stale, 'pika-h3-flex-r2v-4k-rt', {
      type: 'video',
      resolution: '4k',
    });
    expect(found.variant.id).toBe('pika-h3-flex-r2v-4k-rt');
    expect(found.template['rtx_vsr']).toBeDefined();
  });

  it('视频适配器的 submit 必须给 resolveVariantWorkflow 传 type(静态防回归)', () => {
    // 2026-11-23 复审发现:曾把 options 改成 { resolution } 而漏掉 type:'video'
    // → findVariant 不自愈 → model.json 新增的变体在未重启后端时报
    //   「未配置工作流模板(workflow=未设置)」400
    const src = fs.readFileSync(
      path.join(__dirname, 'comfyui-video.adapter.ts'),
      'utf-8',
    );
    expect(src).toMatch(
      /resolveVariantWorkflow\([\s\S]{0,400}type:\s*'video'/,
    );
  });
});

describe('4K 保真路线(RTX VSR,方案 C)', () => {
  const VARIANT_RT = 'pika-h3-flex-r2v-4k-rt';
  const WORKFLOW_RT = 'pika-h3-flex-r2v-4k-rt';
  const rtVariant = VARIANTS.find((v) => v.id === VARIANT_RT);

  const rtParams = {
    prompt: '一个女孩走在雨中的街道',
    width: 1920,
    height: 1088,
    length: 124,
    seed: 12345,
    rtxWidth: 3840,
    rtxHeight: 2176,
  };

  it('变体存在、启用,4k 档指向 RTX 工作流', () => {
    expect(rtVariant).toBeDefined();
    expect(rtVariant.enabled).toBe(true);
    expect(rtVariant.workflow_by_resolution['4k']).toBe(WORKFLOW_RT);
    // 档位集合与 4K 标准版一致(同一交付档位的两条路线)
    expect(rtVariant.supports.resolutions).toEqual(
      variant4k.supports.resolutions,
    );
    expect(rtVariant.canvas).toEqual(variant4k.canvas);
  });

  it('RTX 工作流:拆帧 → RTX 超分 → 重新封装 → SaveVideo', () => {
    const wf = injectWorkflow(loadWorkflowTemplate(WORKFLOW_RT), rtParams);
    expect(wf['rtx_vsr'].class_type).toBe('RTXVideoSuperResolution');
    // VIDEO → IMAGE 批(必须经 GetVideoComponents 拆帧)
    expect(wf['video_components'].class_type).toBe('GetVideoComponents');
    expect(wf['rtx_vsr'].inputs['images']).toEqual(['video_components', 0]);
    // 超分后的 IMAGE 批重新封装成视频(fps/音频从拆帧结果取)
    expect(wf['create_video_out'].inputs['images']).toEqual(['rtx_vsr', 0]);
    expect(wf['create_video_out'].inputs['fps']).toEqual(['video_components', 2]);
    expect(wf['create_video_out'].inputs['audio']).toEqual(['video_components', 1]);
    // 与社区包路线不同:RTX 路线**需要** SaveVideo 收尾(它不是 output 节点)
    expect(wf['save_video']).toBeDefined();
  });

  it('RTX 动态 combo 用**同级键**传参(嵌套会报 missing 1 required positional argument)', () => {
    const wf = injectWorkflow(loadWorkflowTemplate(WORKFLOW_RT), rtParams);
    const up = wf['rtx_vsr'].inputs;
    expect(up['resize_type']).toBe('target dimensions');
    expect(up['resize_type.width']).toBe(3840);
    expect(up['resize_type.height']).toBe(2176);
    // 绝不能是嵌套 dict
    expect(typeof up['resize_type']).toBe('string');
    expect(up['quality']).toBe('HIGHBITRATE_HIGH');
    expect(up['strength']).toBe(1.0);
    expect(up['image_encoding']).toBe('8-bit RGB');
  });

  it('RTX 路线不依赖 RelayVSR(不加载社区包权重,显存/内存更省)', () => {
    const wf = injectWorkflow(loadWorkflowTemplate(WORKFLOW_RT), rtParams);
    expect(wf['relayvsr_upscale']).toBeUndefined();
    expect(wf['relayvsr_model']).toBeUndefined();
  });

  it('目标宽高 8 对齐(节点 INT step=8;平台侧仍主动对齐)', () => {
    for (const [w, h] of [
      [1920, 1088],
      [1088, 1920],
      [1456, 1088],
      [1088, 1088],
      [1920, 832],
    ]) {
      const size = resolveRtxTargetSize(w, h);
      expect(size.width % 8).toBe(0);
      expect(size.height % 8).toBe(0);
      expect(size.width).toBeGreaterThanOrEqual(64);
      expect(size.height).toBeGreaterThanOrEqual(64);
    }
  });

  it('16:9 → 3840×2176,9:16 → 2176×3840(与社区包路线同一交付口径)', () => {
    expect(resolveRtxTargetSize(1920, 1088)).toEqual({
      width: 3840,
      height: 2176,
    });
    expect(resolveRtxTargetSize(1088, 1920)).toEqual({
      width: 2176,
      height: 3840,
    });
  });

  it('1:1 受像素量上限保护(不会归一到 3840×3840 → 必然 OOM)', () => {
    const size = resolveRtxTargetSize(1088, 1088);
    expect(size.width).toBeLessThan(3840);
    // 容差 1%:8 对齐后的舍入会带来约 0.01% 的像素量偏差(实测 3232² vs 上限差 1024 px)
    expect(size.width * size.height).toBeLessThanOrEqual(
      3840 * 2176 * 1.25 * 1.01,
    );
  });
});

describe('适配器按档位选画布与工作流(端到端口径)', () => {
  let adapter: ComfyUIVideoAdapter;

  beforeAll(async () => {
    adapter = new ComfyUIVideoAdapter();
    await adapter.initialize();
  });

  const request = (modelId: string, duration: number, resolution: string, ratio = '16:9') =>
    ({
      modelId,
      taskType: 'video',
      operation: 'text_to_video',
      input: { text: '测试提示词' },
      parameters: { duration, resolution, ratio },
    }) as any;

  const canvasOf = (modelId: string, resolution: string, ratio = '16:9') => {
    const variant = findVariant((adapter as any).config.variants, modelId, 'video');
    const out: any = (adapter as any).resolveVariantCanvas(variant, request(modelId, 5, resolution, ratio));
    return out;
  };

  it('4k 档:画布按 1080p 生成基线取(1920×1088),交付档仍是 4k', () => {
    const out = canvasOf(VARIANT_4K_ID, '4k');
    expect(out.width).toBe(1920);
    expect(out.height).toBe(1088);
    expect(out.effectiveResolution).toBe('4k');
  });

  it('4k 档各画幅:画布与 1080p 档完全一致(超分前的低清尺寸)', () => {
    for (const ratio of ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']) {
      const fourK = canvasOf(VARIANT_4K_ID, '4k', ratio);
      const base = canvasOf(VARIANT_4K_ID, '1080p', ratio);
      expect([fourK.width, fourK.height]).toEqual([base.width, base.height]);
    }
  });

  it('4k 档 16:9 的 2x 结果是 3840×2176(UHD 4K 宽度)', () => {
    const out = canvasOf(VARIANT_4K_ID, '4k');
    expect(out.width * 2).toBe(3840);
    expect(out.height * 2).toBe(2176);
  });

  it('同变体的 720p/1080p 档走普通画布(不变超分基线)', () => {
    const p720 = canvasOf(VARIANT_4K_ID, '720p');
    expect(p720.width).toBe(1344);
    expect(p720.height).toBe(768);
    expect(p720.effectiveResolution).toBe('720p');
    const p1080 = canvasOf(VARIANT_4K_ID, '1080p');
    expect(p1080.width).toBe(1920);
    expect(p1080.height).toBe(1088);
  });

  it('不支持的档位回退到不高于它的最大档(4k 层级 2160 参与排序)', () => {
    // 请求 2160p(不在声明列表)→ 回退到 4k(2160)
    expect(canvasOf(VARIANT_4K_ID, '2160p').effectiveResolution).toBe('4k');
    // 请求 2k(不在声明列表,层级 2)→ 都比它高 → 取列表首档 720p
    expect(canvasOf(VARIANT_4K_ID, '2k').effectiveResolution).toBe('720p');
  });

  it('既有变体逐字节不变(H3 标准版 720p 仍是 1248×704)', () => {
    const out: any = adapter.transformRequest(request('minimax-h3-r2v', 6, '720p'));
    expect(out.width).toBe(1248);
    expect(out.height).toBe(704);
    expect(out.length).toBe(141);
  });

  it('Pika 标准版变体不受 4k 档影响(720p → 1344×768)', () => {
    const out: any = adapter.transformRequest(request('pika-h3-flex-r2v', 6, '720p'));
    expect(out.width).toBe(1344);
    expect(out.height).toBe(768);
    expect(out.length).toBe(158);
  });
});
