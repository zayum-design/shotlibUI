/**
 * H3 IR 接入独立参考音频的回归(2026-11-29)
 *
 * 背景:官方 MiniMaxH3ReferenceToVideo 有 ref_audios 槽位,提示词用 <Audio N> 寻址,
 * 但 IR 此前完全不认识 [音频N] → 改写后音频挂上了也点名不到。
 * 本 spec 锁定:①标签转换与越界剔除;②参考音频入缓存签名;③无音频的存量入参签名不变;
 * ④首尾帧/文生视频不受影响(非目标路径零改动)。
 */
describe('H3 IR 参考音频', () => {
  let assembleInputs: any;
  let oldBackend: string | undefined;

  beforeAll(() => {
    oldBackend = process.env.MINIMAXH3_IR_BACKEND;
    process.env.MINIMAXH3_IR_BACKEND = 'official';
    assembleInputs = require('./minimaxh3-ir.service').assembleMinimaxH3IrInputs;
  });

  afterAll(() => {
    if (oldBackend === undefined) delete process.env.MINIMAXH3_IR_BACKEND;
    else process.env.MINIMAXH3_IR_BACKEND = oldBackend;
  });

  const base = {
    isFl2v: false,
    isR2v: true,
    prompt: '角色音色参考[音频1],另一角色参考[音频2]',
    duration: 5,
    ratio: '16:9',
    referenceImageUrls: ['https://oss/a.png'],
  };

  it('r2v: [音频N] 转 <Audio N>,音频 URL 进入 audioUrls', () => {
    const urls = ['https://oss/v1.mp3', 'https://oss/v2.wav'];
    const out = assembleInputs({ ...base, referenceAudioUrls: urls });
    expect(out.prompt).toBe('角色音色参考<Audio 1>,另一角色参考<Audio 2>');
    expect(out.audioUrls).toEqual(urls);
  });

  it('r2v: 越界引用剔除(提示词引用了不存在的音频槽位)', () => {
    const out = assembleInputs({
      ...base,
      prompt: '参考[音频1] 和 [音频3]',
      referenceAudioUrls: ['https://oss/v1.mp3'],
    });
    expect(out.prompt).toBe('参考<Audio 1> 和 ');
    expect(out.audioUrls).toHaveLength(1);
  });

  it('r2v: 超过官方上限 3 条时截断,签名随音频变化', () => {
    const three = ['a.mp3', 'b.mp3', 'c.mp3'];
    const four = [...three, 'd.mp3'];
    const a = assembleInputs({ ...base, referenceAudioUrls: three });
    const b = assembleInputs({ ...base, referenceAudioUrls: three });
    const c = assembleInputs({ ...base, referenceAudioUrls: four });
    expect(a.audioUrls).toEqual(three);
    expect(b.audioUrls).toEqual(three);
    expect(b.imagesSig).toBe(a.imagesSig);
    // 第 4 条被截断 → 有效音频相同 → 签名相同(与提交路径实际挂载一致)
    expect(c.imagesSig).toBe(a.imagesSig);
    const changed = assembleInputs({
      ...base,
      referenceAudioUrls: ['a.mp3', 'b.mp3', 'x.mp3'],
    });
    expect(changed.imagesSig).not.toBe(a.imagesSig);
  });

  it('无参考音频的存量入参:签名与旧口径完全一致(缓存不整体失效)', () => {
    const withUndefined = assembleInputs(base);
    const withEmpty = assembleInputs({ ...base, referenceAudioUrls: [] });
    expect(withUndefined.imagesSig).toBe(withEmpty.imagesSig);
    expect(withUndefined.audioUrls).toEqual([]);
  });

  it('fl2v/t2v: 即使请求带了音频也不进 IR 输入(非目标路径零改动)', () => {
    const fl = assembleInputs({
      isFl2v: true,
      isR2v: false,
      prompt: '首尾帧[音频1]',
      duration: 5,
      firstFrameUrl: 'https://oss/first.png',
      lastFrameUrl: 'https://oss/last.png',
      referenceAudioUrls: ['https://oss/v1.mp3'],
    });
    expect(fl.audioUrls).toEqual([]);
    expect(fl.prompt).toBe('首尾帧[音频1]');

    const t2v = assembleInputs({
      isFl2v: false,
      isR2v: false,
      prompt: '文生视频[音频1]',
      duration: 5,
      referenceAudioUrls: ['https://oss/v1.mp3'],
    });
    expect(t2v.audioUrls).toEqual([]);
    expect(t2v.prompt).toBe('文生视频[音频1]');
  });
});
