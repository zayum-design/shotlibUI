/**
 * H3 独立参考音频端到端运行时验证(2026-11-29 深度核查)
 *
 * 前面的 h3-audio-refs.spec.ts 只锁纯函数;这里用真实 adapter.submit() 走完整提交链:
 * 反AI后缀 → 标签转换 → injectWorkflow → 音频取料/上传 → LoadAudio → ref_audios 点分键
 * → 最终 /prompt 工作流,断言「提示词里的 <Audio N>」与「实际注入的音频槽位」一一对应。
 * mock 只在网络边界(取料/上传/提交),不碰适配器自身逻辑。
 */
import { ComfyUIVideoAdapter } from './comfyui-video.adapter';
import {
  hasClassNode,
  submitPrompt,
  uploadImage,
} from './comfyui-api';

jest.mock('./comfyui-api', () => {
  const actual = jest.requireActual('./comfyui-api');
  return {
    ...actual,
    uploadImage: jest.fn(),
    hasClassNode: jest.fn(),
    submitPrompt: jest.fn(),
  };
});

const mockUpload = uploadImage as jest.Mock;
const mockHasClass = hasClassNode as jest.Mock;
const mockSubmit = submitPrompt as jest.Mock;

describe('ComfyUI H3 参考音频提交链', () => {
  let adapter: ComfyUIVideoAdapter;
  let submitted: any;
  let uploadedNames: string[];

  const makeRequest = (overrides: Record<string, unknown> = {}): any => ({
    modelId: 'minimax-h3-r2v',
    taskType: 'video',
    operation: 'references_to_video',
    input: {
      text: '角色音色参考[音频1]，另一角色参考[音频2]',
      referenceImageUrls: [],
      referenceAudioUrls: [
        'https://oss.example.com/a/voice-1.mp3',
        'https://oss.example.com/b/voice-2.WAV?sign=x',
      ],
      ...overrides,
    },
    parameters: { duration: 5, ratio: '16:9', resolution: '720p' },
  });

  beforeAll(async () => {
    process.env.COMFYUI_BASE_URL = 'http://127.0.0.1:8800';
    adapter = new ComfyUIVideoAdapter();
    await adapter.initialize();
  });

  beforeEach(() => {
    uploadedNames = [];
    mockHasClass.mockReset().mockResolvedValue(true);
    mockUpload.mockReset().mockImplementation(async (_f: any, _b: any, _blob: any, name: string) => {
      uploadedNames.push(name);
      return name;
    });
    mockSubmit.mockReset().mockImplementation(async (_f: any, _b: any, wf: any) => {
      submitted = wf;
      return { prompt_id: 'prompt-audio', number: 1 };
    });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(3),
    }) as any;
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(() => delete process.env.COMFYUI_BASE_URL);

  it('两条音频全部成功:<Audio N> 与 ref_audios.N 一一对应,扩展名保留', async () => {
    await adapter.submit(makeRequest());
    const r2v = submitted.r2v.inputs;
    expect(r2v.prompt).toContain('<Audio 1>');
    expect(r2v.prompt).toContain('<Audio 2>');
    expect(r2v.prompt).not.toContain('[音频');
    expect(r2v['ref_audios.ref_audio_0']).toEqual(['load_refaudio_1', 0]);
    expect(r2v['ref_audios.ref_audio_1']).toEqual(['load_refaudio_2', 0]);
    expect(submitted['load_refaudio_1'].class_type).toBe('LoadAudio');
    expect(submitted['load_refaudio_2'].class_type).toBe('LoadAudio');
    expect(uploadedNames[0]).toMatch(/\.mp3$/);
    expect(uploadedNames[1]).toMatch(/\.wav$/);
  });

  it('中间一条取料失败:删掉对应标签,后续重编号且槽位密集不空洞', async () => {
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url.includes('a.mp3')) throw new Error('OSS 404');
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(3) };
    });
    const req = makeRequest({
      text: '参考[音频1] / [音频2] / [音频3]',
      referenceAudioUrls: ['a.mp3', 'b.mp3', 'c.mp3'],
    });
    await adapter.submit(req);
    const r2v = submitted.r2v.inputs;
    // 第 1 条失败 ⇒ 原 <Audio 1> 删除;原 2、3 重编号为 1、2
    expect(r2v.prompt).toBe('参考 / <Audio 1> / <Audio 2>');
    expect(r2v['ref_audios.ref_audio_0']).toEqual(['load_refaudio_1', 0]);
    expect(r2v['ref_audios.ref_audio_1']).toEqual(['load_refaudio_2', 0]);
    expect(r2v['ref_audios.ref_audio_2']).toBeUndefined();
  });

  it('超过 3 条:尾部截断且越界 <Audio 4> 被剔除', async () => {
    const req = makeRequest({
      text: '参考[音频1][音频2][音频3][音频4]',
      referenceAudioUrls: ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3'],
    });
    await adapter.submit(req);
    const r2v = submitted.r2v.inputs;
    expect(r2v['ref_audios.ref_audio_2']).toEqual(['load_refaudio_3', 0]);
    expect(r2v['ref_audios.ref_audio_3']).toBeUndefined();
    expect(r2v.prompt).toContain('<Audio 3>');
    expect(r2v.prompt).not.toContain('<Audio 4>');
    expect(mockUpload).toHaveBeenCalledTimes(3);
  });

  it('无参考音频:不注入 LoadAudio/ref_audios,提示词零改动(非目标路径)', async () => {
    const req = makeRequest({ referenceAudioUrls: undefined });
    await adapter.submit(req);
    expect(Object.keys(submitted).some((k) => k.startsWith('load_refaudio'))).toBe(false);
    expect(submitted.r2v.inputs['ref_audios.ref_audio_0']).toBeUndefined();
    // 无音频时 [音频N] 必须原样保留(不制造悬空 <Audio N>),这是本次修复的回归点
    expect(submitted.r2v.inputs.prompt).toBe(req.input.text);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('服务器缺 LoadAudio:结构化报错,不提交半份工作流', async () => {
    mockHasClass.mockResolvedValue(false);
    await expect(adapter.submit(makeRequest())).rejects.toMatchObject({
      code: 'COMFYUI_MISSING_NODE',
      retryable: false,
    });
    expect(mockSubmit).not.toHaveBeenCalled();
  });
});
