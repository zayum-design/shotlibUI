/**
 * H3 高清版变体工作流模板回归测试(2026-11-06)
 *
 * 背景(服务器实测,prompt_id 3df2f7f6 / 058dc127):
 * 同 prompt、同模型(标准版,无 sparse/INT8 节点)、同 20 步、同 7 张参考图,
 * 仅画布不同:
 *   720p 21:9 = 1280x544(短边 544 = H3 原生 768 的 71%)
 *     → Shot 1 远景角色仅 ~55px 高,脸完全是糊团;近景脸 119x119px 也蜡化(无睫毛/发丝)
 *   1080p 21:9 = 1920x832(短边 832)
 *     → 远景角色 ~330px 高、脸清晰;近景脸 153x153px 有睫毛/发丝/皮肤纹理
 * 结论:H3 原生画布是「短边 768」(官方训练分辨率,16:9 → 1344x768),
 * 画幅越宽标准阶梯把短边压得越狠 → 远景人脸必糊。高清版锚定原生短边出画布。
 *
 * 本测试锁三件事:
 * 1) 模板占位符必须被 injectWorkflow 全部替换(残留会在提交时被服务端拒);
 * 2) 高清版**不得**含稀疏注意力/INT8 attention 节点——那会让注意力被稀疏掉,
 *    与「远景人脸要清晰」的目标直接冲突,且会静默退化成另一条画质路径;
 * 3) guider/scheduler 必须直连 shift(未经 sparse/backend 包装)。
 */
import { injectWorkflow, secondsToH3Length } from './comfyui-workflow';
import { loadWorkflowTemplate } from './comfyui-shared';

describe('H3 高清版变体工作流模板', () => {
  const params = {
    prompt: '一个女孩走在雨中的街道',
    width: 1792,
    height: 768,
    length: 243,
    seed: 12345,
    steps: 40,
  };

  it('高清版模板可被完整注入,不残留未替换占位符', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('h3-r2v-hd'), params);
    const residue = JSON.stringify(wf).match(/__[A-Z0-9_]+__/g);
    expect(residue).toBeNull();
  });

  it('不含稀疏注意力 / INT8 attention 节点(远景人脸清晰度优先)', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('h3-r2v-hd'), params);
    expect(wf['sparse']).toBeUndefined();
    expect(wf['backend']).toBeUndefined();
    // guider/scheduler 直连 shift:注意力全 dense、走 pytorch attention
    expect(wf['guider'].inputs['model']).toEqual(['shift', 0]);
    expect(wf['scheduler'].inputs['model']).toEqual(['shift', 0]);
  });

  it('画布与步数由占位符注入(原生短边 768 → 21:9 = 1792x768,40 步)', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('h3-r2v-hd'), params);
    const r2v = wf['r2v'];
    expect(r2v.inputs['width']).toBe(1792);
    expect(r2v.inputs['height']).toBe(768);
    // 步数走 __STEPS__ 占位符,由 adapter 按变体声明(40)+env 覆盖决定
    expect(wf['scheduler'].inputs['steps']).toBe(40);
    // 帧网格 17k+5(10 秒 → 243 帧),与标准版一致
    expect(secondsToH3Length(10)).toBe(243);
  });

  it('参考图仍走 ref_image_size=max(官方口径:best identity fidelity)', () => {
    const wf = injectWorkflow(loadWorkflowTemplate('h3-r2v-hd'), params);
    // max = 独立 2048 短边;原生画布下参考图总量(7.24MP)比 match 更小,
    // 且 match 会把参考图降到画布面积 → 身份细节反而更差,故保持 max
    expect(wf['r2v'].inputs['ref_image_size']).toBe('max');
  });

  it('输出前缀与标准版区分(便于服务器侧排查是哪一档出的片)', () => {
    const hd = injectWorkflow(loadWorkflowTemplate('h3-r2v-hd'), params);
    const std = injectWorkflow(loadWorkflowTemplate('h3-r2v'), params);
    expect(hd['save_video'].inputs['filename_prefix']).toBe('shotlib/h3_r2v_hd');
    expect(std['save_video'].inputs['filename_prefix']).toBe('shotlib/h3_r2v');
  });

  it('高清版与标准版的节点集完全一致(只差画布/步数,无隐藏结构差异)', () => {
    const hd = injectWorkflow(loadWorkflowTemplate('h3-r2v-hd'), params);
    const std = injectWorkflow(loadWorkflowTemplate('h3-r2v'), params);
    expect(Object.keys(hd).sort()).toEqual(Object.keys(std).sort());
  });
});
