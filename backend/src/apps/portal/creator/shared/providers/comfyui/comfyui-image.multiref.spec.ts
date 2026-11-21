/**
 * ComfyUI 图片链路「多参考图挂载」契约(2026-11-20)
 *
 * 背景(用户实测):Step4 首帧生成提交的任务
 * (ComfyUI prompt_id=4cbee6eb-605c-41ff-ad9b-492f1db5d695)里
 * 提示词写了三个参考图序号——`穆生破屋[图片1]`(场景)、
 * `穆生-冬夜破屋照[图片2]`(角色形象照)、`丑狐人物多视图[图片3]`(角色多视图)——
 * 但工作流里只有一个 `load_image` 节点 ⇒ **只有第 1 张(场景)进了模型，
 * 两张角色参考图被静默丢弃** ⇒ 画面里角色与形象照对不上。
 *
 * 根因:图片链路只挂载第 1 张(槽位 images.image_0),其余参考图不进工作流;
 * 且 H3 寻址改写把 pictureCount 写死为 1 ⇒ [图片2]/[图片3] 连标签都不会被改写。
 *
 * 本 spec 锁住修复后的不变量:
 * ① 槽位计划:H3(autogrow images.image_N)= 9 槽;Qwen 多图节点(Plus)= 3 槽;
 *    Qwen 单图节点 = 1 槽(老服务器回退);纯文生图工作流 = 无槽位。
 * ② 挂载:第 1 张走模板自带 LoadImage,第 2 张起新建 LoadImage 挂到对应槽位。
 * ③ 序号:图没挂上时提示词里的悬空序号必须删除、其余整体前移。
 * ④ 寻址:<Picture N> 改写必须按**实际挂载张数**做(N>1 时 [图片2] 也要能寻址)。
 */
import { loadWorkflowTemplate } from './comfyui-shared';
import {
  MAX_IMAGE_REF_SLOTS,
  QWEN_PLUS_MAX_SLOTS,
  mountReferenceImages,
  renumberReferenceMarkers,
  resolveImageRefSlotPlan,
  rewriteChineseReferenceTags,
  upgradeSingleRefTemplate,
} from './comfyui-image.adapter';
import { injectWorkflow } from './comfyui-workflow';


/**
 * 模板副本（loadWorkflowTemplate 返回的是**缓存对象**，
 * 测试里就地改会污染后续用例 —— 生产代码同样因此必须先克隆）
 */
function cloneTemplate(key: string): any {
  return structuredClone(loadWorkflowTemplate(key));
}

describe('ComfyUI 图片链路 参考图槽位计划', () => {
  it('H3 以图编辑:MiniMaxH3ImageConditioning 走 images.image_N(autogrow,0 基)', () => {
    const plan = resolveImageRefSlotPlan(
      cloneTemplate('minimax-h3-image-edit'),
    );
    expect(plan).not.toBeNull();
    expect(plan!.nodeId).toBe('conditioning');
    expect(plan!.max).toBe(MAX_IMAGE_REF_SLOTS);
    // 0 基槽位名(与视频链路 ref_images.ref_image_0 同口径):
    // 1 基时服务端虽能跑,但 ComfyUI 界面按槽位名渲染 → image_0 空槽、整体错位一格。
    expect(plan!.slotKey(0)).toBe('images.image_0');
    expect(plan!.slotKey(1)).toBe('images.image_1');
    expect(plan!.slotKey(8)).toBe('images.image_8');
  });

  it('Qwen 图生图编辑(单图节点):只有 image 一个槽位', () => {
    const plan = resolveImageRefSlotPlan(cloneTemplate('qwen-image-edit'));
    expect(plan).not.toBeNull();
    expect(plan!.nodeId).toBe('encode');
    expect(plan!.max).toBe(1);
    expect(plan!.slotKey(0)).toBe('image');
  });

  it('Qwen 多图节点(Plus):image1..image3 三个槽位', () => {
    const tpl = cloneTemplate('qwen-image-edit');
    tpl['encode'].class_type = 'TextEncodeQwenImageEditPlus';
    tpl['encode'].inputs.image1 = tpl['encode'].inputs.image;
    delete tpl['encode'].inputs.image;
    const plan = resolveImageRefSlotPlan(tpl);
    expect(plan!.nodeId).toBe('encode');
    expect(plan!.max).toBe(QWEN_PLUS_MAX_SLOTS);
    expect(plan!.slotKey(0)).toBe('image1');
    expect(plan!.slotKey(2)).toBe('image3');
  });

  it('纯文生图工作流:无参考图槽位(参考图不会被模型使用)', () => {
    expect(
      resolveImageRefSlotPlan(cloneTemplate('qwen-image-t2i')),
    ).toBeNull();
    expect(
      resolveImageRefSlotPlan(cloneTemplate('minimax-h3-image-t2i')),
    ).toBeNull();
  });
});

describe('ComfyUI 图片链路 多参考图挂载', () => {
  it('H3:第 2 张起新建 LoadImage 并挂 images.image_N', () => {
    const tpl = cloneTemplate('minimax-h3-image-edit');
    const plan = resolveImageRefSlotPlan(tpl)!;
    const workflow = injectWorkflow(tpl, {
      prompt: 'x',
      width: 2048,
      height: 2048,
      seed: 1,
      images: { IMAGE_1: 'ref1.png' },
    });
    mountReferenceImages(workflow, plan, [
      { name: 'ref1.png' },
      { name: 'ref2.png' },
      { name: 'ref3.png' },
    ]);
    expect(workflow['load_image'].inputs.image).toBe('ref1.png');
    expect(workflow['conditioning'].inputs['images.image_0']).toEqual([
      'load_image',
      0,
    ]);
    expect(workflow['conditioning'].inputs['images.image_1']).toEqual([
      'load_ref_2',
      0,
    ]);
    expect(workflow['conditioning'].inputs['images.image_2']).toEqual([
      'load_ref_3',
      0,
    ]);
    expect(workflow['load_ref_2'].class_type).toBe('LoadImage');
    expect(workflow['load_ref_2'].inputs.image).toBe('ref2.png');
  });

  it('Qwen(Plus 升级后):第 2/3 张挂 image2/image3', () => {
    const tpl = cloneTemplate('qwen-image-edit');
    tpl['encode'].class_type = 'TextEncodeQwenImageEditPlus';
    tpl['encode'].inputs.image1 = tpl['encode'].inputs.image;
    delete tpl['encode'].inputs.image;
    const plan = resolveImageRefSlotPlan(tpl)!;
    const workflow = injectWorkflow(tpl, {
      prompt: 'x',
      width: 1024,
      height: 1024,
      seed: 1,
      steps: 30,
      denoise: 1,
      images: { IMAGE_1: 'ref1.png' },
    });
    mountReferenceImages(workflow, plan, [
      { name: 'ref1.png' },
      { name: 'ref2.png' },
      { name: 'ref3.png' },
    ]);
    expect(workflow['encode'].inputs.image1).toEqual(['load_image', 0]);
    expect(workflow['encode'].inputs.image2).toEqual(['load_ref_2', 0]);
    expect(workflow['encode'].inputs.image3).toEqual(['load_ref_3', 0]);
    expect(workflow['encode'].inputs.image).toBeUndefined();
  });

  it('单图节点(老服务器无 Plus):槽位上限自保护,不覆盖模板自带连线', () => {
    const tpl = cloneTemplate('qwen-image-edit');
    const plan = resolveImageRefSlotPlan(tpl)!;
    expect(plan.max).toBe(1);
    const workflow = injectWorkflow(tpl, {
      prompt: 'x',
      width: 1024,
      height: 1024,
      seed: 1,
      steps: 30,
      denoise: 1,
      images: { IMAGE_1: 'ref1.png' },
    });
    // 越界传入 3 张：只能挂 1 张，且模板自带的 image 连线必须保留
    mountReferenceImages(workflow, plan, [
      { name: 'ref1.png' },
      { name: 'ref2.png' },
      { name: 'ref3.png' },
    ]);
    expect(workflow['encode'].inputs.image).toEqual(['load_image', 0]);
    expect(workflow['load_ref_2']).toBeUndefined();
  });

  it('只有 1 张参考图时不多建节点(非目标路径零改动)', () => {
    const tpl = cloneTemplate('minimax-h3-image-edit');
    const plan = resolveImageRefSlotPlan(tpl)!;
    const workflow = injectWorkflow(tpl, {
      prompt: 'x',
      width: 2048,
      height: 2048,
      seed: 1,
      images: { IMAGE_1: 'ref1.png' },
    });
    mountReferenceImages(workflow, plan, [{ name: 'ref1.png' }]);
    expect(workflow['load_ref_2']).toBeUndefined();
    expect(workflow['conditioning'].inputs['images.image_1']).toBeUndefined();
  });
});

describe('ComfyUI 图片链路 参考图序号(取料失败/超槽位)', () => {
  it('没挂上的序号被删除,其余整体前移', () => {
    // 原始:图1(场景) 图2(角色A) 图3(角色B);图2 取料失败 → 图3 变成 图2
    const okMap = new Map<number, number>([
      [1, 1],
      [3, 2],
    ]);
    const out = renumberReferenceMarkers(
      '穆生破屋[图片1]，穆生-冬夜破屋照[图片2]，丑狐人物多视图[图片3]',
      okMap,
    );
    expect(out).toContain('穆生破屋[图片1]');
    expect(out).not.toContain('[图片2]，');
    expect(out).toContain('丑狐人物多视图[图片2]');
  });

  it('<Picture N> 形态同样处理', () => {
    const out = renumberReferenceMarkers(
      'a <Picture 1> b <Picture 3>',
      new Map([[1, 1]]),
    );
    expect(out).toBe('a <Picture 1> b ');
  });

  it('序号全挂上时逐字节不变', () => {
    const src = '穆生破屋[图片1]，丑狐[图片2]';
    expect(
      renumberReferenceMarkers(
        src,
        new Map([
          [1, 1],
          [2, 2],
        ]),
      ),
    ).toBe(src);
  });

  it('前置提示词主体行:引用缺图的分句整句删掉,其余分句与编号保留', () => {
    const line =
      '- 林薇（女）：28岁；专属面部五官长相全程锁定完美复刻 [图2]，绝对不能改动；穿衣穿搭造型严格遵守 [图1]。';
    const out = renumberReferenceMarkers(line, new Map([[1, 1]]));
    expect(out).not.toContain('面部五官长相');
    expect(out).not.toContain('[图2]');
    expect(out).toContain('穿衣穿搭造型严格遵守 [图1]');
  });

  it('主体行只剩抬头时整行丢弃(不留无约束的噪声行)', () => {
    const line = '- 林薇（女）：专属面部五官长相全程锁定完美复刻 [图2]，绝对不能改动。';
    expect(renumberReferenceMarkers(line, new Map())).toBe('');
  });

  it('主体行只引用缺图时整行丢弃(场景锁随场景图一起消失)', () => {
    const line = '- 场景：参考 [图2]（林家客厅），图片仅做风格参考';
    expect(renumberReferenceMarkers(line, new Map([[1, 1]]))).toBe('');
  });

  it('缺图在后时,前面的分句与编号保留', () => {
    const line = '- 林薇（女）：面部严格参考 [图1]；服装严格遵守 [图2]';
    const out = renumberReferenceMarkers(line, new Map([[1, 1]]));
    expect(out).toContain('面部严格参考 [图1]');
    expect(out).not.toContain('[图2]');
  });
});

describe('ComfyUI 图片链路 <Picture N> 寻址(按实际挂载张数)', () => {
  it('挂载 3 张时 [图片2]/[图片3] 都要能被寻址', () => {
    const out = rewriteChineseReferenceTags(
      '穆生破屋[图片1]，穆生-冬夜破屋照[图片2]，丑狐人物多视图[图片3]',
      3,
    );
    expect(out).toBe(
      '穆生破屋<Picture 1>，穆生-冬夜破屋照<Picture 2>，丑狐人物多视图<Picture 3>',
    );
  });

  it('只挂载 1 张时 [图片2] 不改写(避免造出寻址不到的悬空标签)', () => {
    const out = rewriteChineseReferenceTags('a[图片1] b[图片2]', 1);
    expect(out).toBe('a<Picture 1> b[图片2]');
  });
});

describe('ComfyUI 图片链路 单图节点→多图节点(Plus)升级', () => {
  const makeFetcher = (installed: boolean) =>
    (async () => {
      if (!installed) {
        return {
          ok: false,
          status: 404,
          text: async () => '',
        } as any;
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            TextEncodeQwenImageEditPlus: { input: { required: {} } },
          }),
      } as any;
    }) as any;

  it('服务器有多图节点:升级成功(image → image1)', async () => {
    const tpl = cloneTemplate('qwen-image-edit');
    const upgraded = await upgradeSingleRefTemplate(
      tpl,
      makeFetcher(true),
      'http://x',
    );
    expect(upgraded).toBe(true);
    expect(tpl['encode'].class_type).toBe('TextEncodeQwenImageEditPlus');
    expect(tpl['encode'].inputs.image1).toEqual(['load_image', 0]);
    expect(tpl['encode'].inputs.image).toBeUndefined();
    // 负向条件节点不带 image → 不升级
    expect(tpl['encode_neg'].class_type).toBe('TextEncodeQwenImageEdit');
  });

  it('服务器无多图节点:保持单图节点(行为与升级前一致,不因缺节点提交失败)', async () => {
    const tpl = cloneTemplate('qwen-image-edit');
    const upgraded = await upgradeSingleRefTemplate(
      tpl,
      makeFetcher(false),
      'http://x',
    );
    expect(upgraded).toBe(false);
    expect(tpl['encode'].class_type).toBe('TextEncodeQwenImageEdit');
    expect(tpl['encode'].inputs.image).toEqual(['load_image', 0]);
  });
});
