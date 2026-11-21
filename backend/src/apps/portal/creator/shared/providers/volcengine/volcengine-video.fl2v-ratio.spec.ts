/**
 * 火山引擎视频适配器「首尾帧模式不下发 ratio」契约(2026-11-20)
 *
 * 背景(用户实测报错):
 *   [VolcEngine] 当前模型不支持该画面比例，请切换其他比例后重试.
 *   平台原文："the parameter ratio specified in the request is not valid"
 *              "For first-frame or first-last-frame generation,
 *               the output ratio follows the first-frame image."
 *
 * 火山在「首帧 / 首尾帧」模式下**输出比例跟随首帧图**，ratio 不是可填参数：
 * 传了项目比例(如 9:16)会被判非法 ⇒ 400。
 * 而报错文案让用户「切换比例」是误导——首帧图本身就是按项目比例生成的。
 *
 * 全能参考(references_to_video)/文生视频(text_to_video)没有首帧图，
 * 比例必须显式下发 ⇒ 那两条路径保持原样。
 */
import { VolcEngineVideoAdapter } from './volcengine-video.adapter';

type Req = any;

function makeRequest(operation: string, ratio?: string): Req {
  return {
    modelId: 'doubao-seedance-2-5-260628',
    taskType: 'video',
    operation,
    input: {
      text: '测试提示词',
      firstFrameUrl: 'https://cdn/first.png',
      lastFrameUrl: 'https://cdn/last.png',
    },
    parameters: {
      ratio,
      duration: 5,
    },
  };
}

describe('火山引擎视频适配器 · 首尾帧模式的 ratio', () => {
  let adapter: VolcEngineVideoAdapter;

  beforeAll(async () => {
    adapter = new VolcEngineVideoAdapter();
    await adapter.initialize();
  });

  it('首尾帧模式(frames_to_video):不下发 ratio(输出比例跟随首帧图)', () => {
    const body = adapter.transformRequest(
      makeRequest('frames_to_video', '9:16'),
    );
    expect(body.ratio).toBeUndefined();
    // 首尾帧两张图照常提交(role 决定)
    const images = body.content.filter((c: any) => c.type === 'image_url');
    expect(images.map((c: any) => c.role)).toEqual([
      'first_frame',
      'last_frame',
    ]);
  });

  it('全能参考模式(references_to_video):仍按项目比例下发', () => {
    const body = adapter.transformRequest(
      makeRequest('references_to_video', '9:16'),
    );
    expect(body.ratio).toBe('9:16');
  });

  it('文生视频(text_to_video):仍按项目比例下发', () => {
    const body = adapter.transformRequest(
      makeRequest('text_to_video', '16:9'),
    );
    expect(body.ratio).toBe('16:9');
  });

  it('首尾帧模式:其他参数(duration/分辨率/音频开关)不受影响', () => {
    const body = adapter.transformRequest({
      ...makeRequest('frames_to_video', '9:16'),
      parameters: {
        ratio: '9:16',
        duration: 10,
        generateAudio: true,
        resolution: '1080p',
      },
    });
    expect(body.ratio).toBeUndefined();
    expect(body.duration).toBe(10);
    expect(body.generate_audio).toBe(true);
    expect(body.resolution).toBe('1080p');
  });
});
