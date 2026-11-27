/**
 * 音乐 tags 体检的**分派契约**(2026-11-23 复审修复)
 *
 * 背景:tags 体检(music-tags-guard.ts)是**照《ACE-Step-1.5-XL-SFT-提示词规范》写的
 * ACE-Step 专属规则**——剥分段标签、删调性名(C minor)、删编曲词(layered / and drums)、
 * 删 bpm/seconds 数字,并**强制在结尾追加**
 * `clean articulate attacks, short clear note releases, no harsh overtones`。
 *
 * 原实现按「非 minimax」一刀切 → 把这套 ACE-Step 专属规则套到了**所有**其它音乐模型上:
 *   Suno V6 / V6_MINI(providers/suno/model.json 里 enabled:true)的 input.text 是原样
 *   当 prompt 提交的 → 提示词被改成
 *   "Female vocals, warm piano ballad, , clean articulate attacks, ...":
 *   调性/层次/速度全丢,还多一句 ACE-Step 专属的「发音质感」(Suno 会当演唱/制作风格描述,
 *   可能触发念白式咬字)。这既是对 Suno 的输出回归,也违反
 *   「公共层不得承载单厂商规则」的厂商隔离铁律。
 *
 * 修复后的契约:**是否体检由变体自己声明**(各厂商在自家 model.json 里声明
 * `supports.tags_guard`),公共层只读该声明 → 公共层零厂商知识。
 *
 * 本 spec 锁三件事:
 * ① 声明了 tags_guard 的变体 → 体检生效;
 * ② 未声明的变体 → 提示词**原样透传**(不被 ACE-Step 规则改写);
 * ③ 声明位只加在真正需要它的变体上(公共层不按厂商名硬编码)。
 */
import { MusicProcessingService } from './music-processing.service';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { ModelSDKService } from '@/shared/ai/application/model-sdk.service';

type Captured = { input: { text: string } };

/** 构造一个只关心「提交给厂商的提示词」的 service(mock 掉一切外部依赖) */
function makeService(supports: Record<string, any> | undefined) {
  const captured: Captured[] = [];
  const modelConfigService = {
    getVariantSupports: jest.fn(() => supports),
  } as unknown as ModelConfigService;
  const modelSDK = {
    submit: jest.fn(async (req: any) => {
      captured.push({ input: req.input });
      return {
        success: true,
        data: { taskId: 'task-1', status: 'pending', provider: 'x' },
      };
    }),
  } as unknown as ModelSDKService;
  const service = new MusicProcessingService(
    {} as any, // sunoAdapter
    modelConfigService,
    modelSDK,
    {} as any, // cloudStorageService
    {} as any, // appConfigService
  );
  return { service, captured };
}

const SUNO_STYLE_PROMPT =
  'Female vocals, warm piano ballad, C minor, layered strings, 90 bpm';

describe('音乐 tags 体检按变体声明分派(厂商隔离)', () => {
  it('声明 supports.tags_guard 的变体 → 体检生效(改写提示词)', async () => {
    const { service, captured } = makeService({ tags_guard: true });
    await service.generate({
      prompt: SUNO_STYLE_PROMPT,
      model: 'ace-step-1.5-xl-sft',
    } as any);
    expect(captured.length).toBe(1);
    // ACE-Step 规则：调性名/编曲词/速度数字被删、发音质感句被追加
    expect(captured[0].input.text).not.toMatch(/C minor/i);
    expect(captured[0].input.text).not.toMatch(/layered/i);
    expect(captured[0].input.text).toContain('clean articulate attacks');
  });

  it('未声明 tags_guard 的变体 → 提示词原样透传(不被 ACE-Step 规则改写)', async () => {
    // 这条是本次修复的核心:Suno 等其它音乐模型不再被套 ACE-Step 专属规则
    const { service, captured } = makeService(undefined);
    await service.generate({
      prompt: SUNO_STYLE_PROMPT,
      model: 'V6',
    } as any);
    expect(captured.length).toBe(1);
    expect(captured[0].input.text).toBe(SUNO_STYLE_PROMPT);
    expect(captured[0].input.text).toContain('C minor');
    expect(captured[0].input.text).not.toContain('clean articulate attacks');
  });

  it('声明为 false 与未声明等价(都不体检)', async () => {
    const { service, captured } = makeService({ tags_guard: false });
    await service.generate({
      prompt: SUNO_STYLE_PROMPT,
      model: 'V6_MINI',
    } as any);
    expect(captured[0].input.text).toBe(SUNO_STYLE_PROMPT);
  });
});

describe('prompt_format 声明位(厂商隔离收尾)', () => {
  const modelJson2 = require('@/shared/providers/comfyui/model.json');
  const variants2: any[] = modelJson2?.variants || [];

  it('MiniMax Music 3 变体声明 prompt_format=caption', () => {
    const mm = variants2.find((v) => v.id === 'minimax-music3-t2m');
    expect(mm).toBeDefined();
    expect(mm.supports?.prompt_format).toBe('caption');
  });

  it('声明 caption 的变体 → 走结构化 caption 维度校验,不做 tags 体检', async () => {
    const { service, captured } = makeService({
      prompt_format: 'caption',
      // 注意:故意**不**声明 tags_guard → 两者互斥,声明了 caption 就不会走 tags 规则
    });
    // 缺维度 → 应抛「提示词格式与 MiniMax Music 3 不匹配」这类明确错误
    const prompt = 'Chinese period film underscore, solo dizi';
    let thrown: any = null;
    try {
      await service.generate({
        prompt,
        model: 'minimax-music3-t2m',
        targetModel: 'minimax-music3-t2m',
      } as any);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeTruthy();
    // 不应提交给厂商(被防呆拦下)
    expect(captured.length).toBe(0);
  });

  it('ACE-Step 变体不声明 prompt_format(默认 tags 一句话流)', () => {
    const ace = variants2.find((v) => v.id === 'ace-step-1.5-xl-sft');
    expect(ace.supports?.prompt_format).toBeUndefined();
  });
});

describe('tags_guard 声明位只在真正需要的变体上', () => {
  const modelJson = require('@/shared/providers/comfyui/model.json');
  const variants: any[] = modelJson?.variants || [];

  it('ACE-Step 变体声明 tags_guard=true', () => {
    const ace = variants.find((v) => v.id === 'ace-step-1.5-xl-sft');
    expect(ace).toBeDefined();
    expect(ace.supports?.tags_guard).toBe(true);
  });

  it('MiniMax Music 3 变体不声明(它的 caption 是结构化元信息,不能套 ACE-Step 规则)', () => {
    const mm = variants.find((v) => v.id === 'minimax-music3-t2m');
    expect(mm).toBeDefined();
    expect(mm.supports?.tags_guard).toBeUndefined();
  });

  it('没有任何变体靠厂商名硬编码(公共层只读能力位)', () => {
    // 除 ACE-Step 外,comfyui 厂商的音乐变体都不声明
    const musicVariants = variants.filter((v) => v.type === 'music');
    for (const v of musicVariants) {
      if (v.id === 'ace-step-1.5-xl-sft') {
        expect(v.supports?.tags_guard).toBe(true);
      } else {
        expect(v.supports?.tags_guard).toBeUndefined();
      }
    }
  });
});
