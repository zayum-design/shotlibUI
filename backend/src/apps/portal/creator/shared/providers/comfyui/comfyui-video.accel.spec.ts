/**
 * H3 加速变体工作流模板回归测试(2026-11-04)
 *
 * 背景:720p/15s/9 参考图的 H3 参考生视频在 ComfyUI 端实测 40.1 分钟,采样占 92%,
 * 优化只能落在注意力实现上。新增 `h3-r2v-accel` 变体,接入 ComfyUI 0.43 内置的
 * BlockSparseAttention(sol-attn)+ ModelAttentionBackend(comfy kitchen INT8 attention)。
 *
 * 本测试锁三件容易踩坑、且在服务端才暴露的事:
 * 1) 模板占位符必须被 injectWorkflow 全部替换(残留会在提交时被服务端拒);
 * 2) `selection` 是带子输入的动态 COMBO,子输入必须用**点分键** `selection.tau`
 *    (与 ref_images.ref_image_N 同一套 autogrow 机制),漏传服务端报
 *    `required_input_missing: selection.tau`;
 * 3) 加速节点必须真正串在 guider/scheduler 的 model 链路上,
 *    否则图能跑但加速不生效(静默退化成 dense,最难察觉)。
 */
import { injectWorkflow, secondsToH3Length } from './comfyui-workflow';
import { loadWorkflowTemplate } from './comfyui-shared';

describe('H3 加速变体工作流模板', () => {
  const params = {
    prompt: '一个女孩走在雨中的街道',
    width: 736,
    height: 1280,
    length: 362,
    seed: 12345,
    steps: 20,
  };

  it('15 秒时长映射到 H3 帧网格上限 362', () => {
    // 帧数由业务时长唯一决定,没有可优化空间;锁定它防止网格改动影响采样成本
    expect(secondsToH3Length(15)).toBe(362);
    expect(secondsToH3Length(12)).toBe(294);
  });

  it('加速模板可被完整注入,不残留未替换占位符', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('h3-r2v-accel'), params);
    const residue = JSON.stringify(wf).match(/__[A-Z0-9_]+__/g);
    expect(residue).toBeNull();
  });

  it('稀疏注意力节点按 API 契约带点分子键 selection.tau', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('h3-r2v-accel'), params);
    const sparse = wf['sparse'];
    expect(sparse.class_type).toBe('BlockSparseAttention');
    expect(sparse.inputs['selection']).toBe('sol-attn');
    // 点分键是硬要求:传成 selection.tau 的嵌套对象或漏传,服务端都会拒
    expect(sparse.inputs['selection.tau']).toBe(1.0);
    expect(sparse.inputs['sink_conditioning']).toBe('exact_kv_and_rows');
  });

  it('末段精化不稀疏(end_percent<1):远景人脸细节靠最后几步定形', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('h3-r2v-accel'), params);
    const sparse = wf['sparse'];
    // 2026-11-06 画质实测:end_percent=1.0 时末段也在稀疏 → 远景人脸发糊;
    // 封顶 0.8 让最后 20% 回到 dense(此值同时是 adapter 运行时覆盖的默认值)
    expect(sparse.inputs['end_percent']).toBe(0.8);
    // 更密的稀疏阈值
    expect(sparse.inputs['selection.tau']).toBe(1.0);
    // extra_tokens 服务端硬上限 256(提交 512 会被 ComfyUI 以 `sparse: extra_tokens` 拒绝)
    expect(sparse.inputs['extra_tokens']).toBe(256);
  });

  it('稀疏参数全部落在服务端合法区间内(防超限被拒:2026-11-06 实测 extra_tokens=512 被拒)', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('h3-r2v-accel'), params);
    const sparse = wf['sparse'];
    const inputs = sparse.inputs as Record<string, unknown>;
    // 服务端 object_info 实测边界(BlockSparseAttention):
    // start_percent/end_percent ∈ [0,1]; min_tokens ∈ [0,1048576]; extra_tokens ∈ [0,256]
    const inRange = (v: unknown, min: number, max: number) =>
      typeof v === 'number' && v >= min && v <= max;
    expect(inRange(inputs['start_percent'], 0, 1)).toBe(true);
    expect(inRange(inputs['end_percent'], 0, 1)).toBe(true);
    expect(inRange(inputs['min_tokens'], 0, 1048576)).toBe(true);
    expect(inRange(inputs['extra_tokens'], 0, 256)).toBe(true);
    // 稀疏窗口必须留出末段 dense(远景人脸细节在最后几步定形)
    expect(Number(inputs['end_percent'])).toBeLessThan(1);
  });

  it('INT8 attention 后端节点正确串在 guider/scheduler 的 model 链路上', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('h3-r2v-accel'), params);
    expect(wf['backend'].class_type).toBe('ModelAttentionBackend');
    expect(wf['backend'].inputs['attention']).toBe('comfy kitchen attention');
    expect(wf['backend'].inputs['model']).toEqual(['sparse', 0]);
    expect(wf['guider'].inputs['model']).toEqual(['backend', 0]);
    expect(wf['scheduler'].inputs['model']).toEqual(['backend', 0]);
  });

  it('标准版模板不含加速节点(非目标路径零改动)', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('h3-r2v'), params);
    expect(wf['sparse']).toBeUndefined();
    expect(wf['backend']).toBeUndefined();
    expect(wf['guider'].inputs['model']).toEqual(['shift', 0]);
    expect(wf['scheduler'].inputs['model']).toEqual(['shift', 0]);
  });
});
