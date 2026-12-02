/**
 * skill 后端不处理视频参考的回归(2026-12-01)
 *
 * 背景:片段挂了视频参考(衍生视频延长/附件视频)时,前端提示词含 [视频N],
 * assemble 此前无条件转成 <Video N> → skill 改写按官方 REF2V 指南保留 →
 * 质量门「输出含 <Video N> 幻觉引用(未附视频)」确定性失败,重试2次白跑。
 * 本 spec 锁定:①skill 后端保留 [视频N] 不转;②③official/openh3 照常转(零回归);
 * ④fl2v/t2v 不受影响。
 */
describe('H3 IR skill 后端视频参考', () => {
  let assembleInputs: any;
  let oldBackend: string | undefined;

  beforeAll(() => {
    oldBackend = process.env.MINIMAXH3_IR_BACKEND;
    assembleInputs = require('./minimaxh3-ir.service').assembleMinimaxH3IrInputs;
  });

  afterAll(() => {
    if (oldBackend === undefined) delete process.env.MINIMAXH3_IR_BACKEND;
    else process.env.MINIMAXH3_IR_BACKEND = oldBackend;
  });

  const base = {
    isFl2v: false,
    isR2v: true,
    prompt: '角色从[图片1]走出,镜头延续[视频1],参考[音频1]',
    duration: 5,
    ratio: '16:9',
    referenceImageUrls: ['https://oss/a.png'],
    referenceAudioUrls: ['https://oss/v1.mp3'],
  };

  it('skill: [视频N] 保留原样(不转 <Video N>),图片/音频标签照常转换', () => {
    process.env.MINIMAXH3_IR_BACKEND = 'skill';
    const out = assembleInputs(base);
    expect(out.prompt).toBe('角色从<Picture 1>走出,镜头延续[视频1],参考<Audio 1>');
    expect(out.prompt).not.toContain('<Video');
  });

  it('official/openh3: [视频N] 照常转 <Video N>(非目标路径零改动)', () => {
    for (const backend of ['official', 'openh3']) {
      process.env.MINIMAXH3_IR_BACKEND = backend;
      const out = assembleInputs(base);
      expect(out.prompt).toBe('角色从<Picture 1>走出,镜头延续<Video 1>,参考<Audio 1>');
    }
  });

  it('fl2v/t2v: 视频标签不受后端影响(非目标路径零改动)', () => {
    process.env.MINIMAXH3_IR_BACKEND = 'skill';
    const fl = assembleInputs({
      isFl2v: true,
      isR2v: false,
      prompt: '首尾帧[视频1]',
      duration: 5,
      firstFrameUrl: 'https://oss/first.png',
      lastFrameUrl: 'https://oss/last.png',
    });
    expect(fl.prompt).toBe('首尾帧[视频1]');
    const t2v = assembleInputs({
      isFl2v: false,
      isR2v: false,
      prompt: '文生[视频1]',
      duration: 5,
    });
    expect(t2v.prompt).toBe('文生[视频1]');
  });
});
