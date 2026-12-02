/**
 * H3 独立参考音频标签/扩展名纯函数回归(2026-11-29)
 *
 * 前端产出 [音频N],H3 官方节点用 <Audio N> 寻址;上传失败后必须删标+重编号,
 * 否则提示词指向不存在的槽位(或指向错误的音频)。
 */
import {
  audioExtensionFromUrl,
  H3_MAX_REF_AUDIOS,
  normalizeAudioReferenceTags,
} from './h3-audio-refs';

describe('H3 参考音频标签归一化', () => {
  it('[音频N] → <Audio N>', () => {
    expect(normalizeAudioReferenceTags('发音音色参考[音频1],语气参考[音频2]')).toBe(
      '发音音色参考<Audio 1>,语气参考<Audio 2>',
    );
  });

  it('已有 <Audio N> 幂等', () => {
    const src = 'voice follows <Audio 1> exactly';
    expect(normalizeAudioReferenceTags(src)).toBe(src);
  });

  it('全部取料成功时编号不变', () => {
    const src = '音色参考[音频1] 与 [音频2]';
    expect(normalizeAudioReferenceTags(src, [0, 1])).toBe(
      '音色参考<Audio 1> 与 <Audio 2>',
    );
  });

  it('中间一条取料失败:删掉对应标签,后续按存活序重编号', () => {
    const src = '[音频1] / [音频2] / [音频3]';
    // 只删标签本身,周围原文(分隔符)保持不动——不改动用户正文的其他字节
    expect(normalizeAudioReferenceTags(src, [0, 2])).toBe(
      '<Audio 1> /  / <Audio 2>',
    );
  });

  it('全部取料失败:所有音频标签清空,不留悬空引用', () => {
    expect(normalizeAudioReferenceTags('音色参考[音频1]', [])).toBe('音色参考');
  });

  it('官方上限为 3 段独立参考音频', () => {
    expect(H3_MAX_REF_AUDIOS).toBe(3);
  });
});

describe('参考音频上传扩展名', () => {
  it('保留签名 query 之外的真实扩展名', () => {
    expect(
      audioExtensionFromUrl('https://oss.example.com/voice/actor-a.WAV?sign=abc'),
    ).toBe('.wav');
  });

  it('无扩展名/非法 URL 回退 .mp3(TTS 预览口径)', () => {
    expect(audioExtensionFromUrl('https://oss.example.com/tts/preview/42')).toBe(
      '.mp3',
    );
    expect(audioExtensionFromUrl('not a url')).toBe('.mp3');
  });
});
