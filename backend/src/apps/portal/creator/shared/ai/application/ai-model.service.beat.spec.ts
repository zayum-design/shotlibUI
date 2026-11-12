/**
 * ai-model.service.beat.spec.ts — 机位段（beats）合成的端到端单测
 *
 * 背景（2026-11-12 实测失败链路，dev 日志 14:23 那次真实调用）：
 *   模型照抄 schema 输出 `"subShots": []`（39/39 全空），并把剧本一整拍塞进一个散文长句
 *   （三件事一句）——「请在正文里分段」的规则 6 轮全部落空。
 *   ⇒ 改为：模型只输出机位段数组，正文由后端合成。
 *
 * 本测试锁住**整条真实链路**（LLM JSON → enrich → 分镜正文 → 视频提示词），
 * 防止以后有人只改模板却忘了后端合成，或合成破坏了末尾易崩锚点。
 */
import { PromptLoaderService } from './services/prompt-loader.service';
import { AIModelService } from './ai-model.service';

const loader = new PromptLoaderService();
const service = new AIModelService(null as any, loader, null as any);

const characters = [
  { id: 'c1', name: '东施-青年' },
  { id: 'c2', name: '村妇甲' },
  { id: 'c3', name: '村妇乙' },
];

/** 一个带 3 个机位段的 shot（模拟 LLM 新契约的输出） */
const episodeWithBeats = {
  title: '片段1：巷口堵路',
  description: '东施挪过来时，挑担村妇迎面撞上把路堵住，东施停步。',
  shots: [
    {
      duration: 4,
      shotType: 'medium',
      beats: [
        {
          scriptLine: '东施捂着胸口，脚步虚浮地从路那头挪过来，脸色灰白。',
          camera: '中景固定',
          text: '【场景:村中大路（白日扬尘）】，@角色:东施-青年(30岁,东施-乡村劳作照)@捂着胸口，脚步虚浮，脸色灰白地从路那头慢慢挪过来，视线钉在远处的路口上，眉峰越拧越紧',
        },
        {
          scriptLine: '几个挑担村妇迎面撞上，担子一撂把路堵住。',
          camera: '过肩镜头',
          text: '远处@角色:村妇甲(30岁,村妇甲-赶集便装照)@和@角色:村妇乙(35岁,村妇乙-赶集便装照)@挑着担子迎面撞上来，担子一撂把路堵住',
        },
        {
          scriptLine: '东施的脚步从拖沓到停住。',
          camera: '特写',
          text: '东施-青年的脚步从拖沓一点点停住，胸口的手从捂住变成抠紧，指节泛白，保持面部特征稳定一致',
        },
      ],
      referencePrompt: '【场景:村中大路（白日扬尘）】，@角色:东施-青年(30岁,东施-乡村劳作照)@站在路中央，中景构图',
    },
  ],
  firstFramePrompt: '【场景:村中大路（白日扬尘）】，@角色:东施-青年(30岁,东施-乡村劳作照)@捂着胸口站在路中央，中景构图',
  lastFramePrompt: '【场景:村中大路（白日扬尘）】，@角色:东施-青年(30岁,东施-乡村劳作照)@手指抠紧衣襟，中景构图',
};

const run = (ep: any) =>
  service.finalizeGeneratedEpisodes(JSON.stringify({ episodes: [ep] }), {
    script: '测试剧本',
    scenes: [],
    characters,
  } as any);

describe('机位段（beats）合成：LLM JSON → 分镜正文 → 视频提示词', () => {
  it('多段机位被合成进分镜正文（带具名景别标识）', () => {
    const eps = run(episodeWithBeats);
    const prompt = eps[0].shots[0].prompt;
    expect(prompt).toContain('镜头1：中景固定');
    expect(prompt).toContain('，过肩镜头：');
    expect(prompt).toContain('，特写：');
    expect(prompt).toContain('担子一撂把路堵住');
    expect(prompt).toContain('指节泛白');
  });

  it('末尾易崩锚点仍在最后（合成不能破坏锚点契约）', () => {
    const eps = run(episodeWithBeats);
    const prompt = eps[0].shots[0].prompt;
    expect(prompt.endsWith('保持面部特征稳定一致')).toBe(true);
    expect(prompt.indexOf('特写：')).toBeLessThan(
      prompt.indexOf('保持面部特征稳定一致'),
    );
  });

  it('beat 里的角色令牌同样被替换成可关联 id 的标记', () => {
    const eps = run(episodeWithBeats);
    const prompt = eps[0].shots[0].prompt;
    expect(prompt).toContain('character-id=');
    expect(prompt).not.toContain('@角色:村妇甲');
  });

  it('视频提示词（videoPrompt）与分镜正文一致（含机位段）', () => {
    const eps = run(episodeWithBeats);
    expect(eps[0].videoPrompt).toContain('过肩镜头：');
    expect(eps[0].videoPrompt).toContain('特写：');
  });

  it('没有 beats 时逐字不变（向后兼容，存量行为零影响）', () => {
    const ep = {
      ...episodeWithBeats,
      shots: [
        {
          duration: 4,
          shotType: 'medium',
          prompt:
            '镜头1：中景固定，【场景:村中大路（白日扬尘）】，@角色:东施-青年(30岁,东施-乡村劳作照)@捂着胸口挪过来，保持面部特征稳定一致',
        },
      ],
    };
    const eps = run(ep);
    const prompt = eps[0].shots[0].prompt;
    expect(prompt).not.toContain('过肩镜头');
    expect(prompt).not.toContain('特写：');
    expect(prompt).toContain('保持面部特征稳定一致');
  });
});

/**
 * 画面分层 + 情绪词（2026-11-12 新增）
 *
 * 背景：实测那次产出里，提示词**已经**包含「画面分层」「情绪词库」整节，
 * 但 29 个分镜里含「前景/后景/虚化」的 = 0 个、用到词库情绪词的 = 4 个
 * ⇒ 祈使句无效。改为**结构化字段**（`layers` / `emotionWord`）+ 后端确定性合成。
 */
describe('画面分层 + 情绪词：LLM JSON → 分镜正文', () => {
  const epWithLayers = {
    ...episodeWithBeats,
    shots: [
      {
        ...episodeWithBeats.shots[0],
        emotionWord: '鼻尖一酸',
        layers: {
          foreground: '村口土路边翻倒的竹筐虚化压住画面左下角',
          background: '半虚的茅屋屋檐与远处扬尘，黄昏侧光从右侧打来',
        },
        // 情绪词必须真的落在正文里（这正是后端探针要核对的东西）
        beats: episodeWithBeats.shots[0].beats.map((b: any, i: number) =>
          i === 2
            ? {
                ...b,
                text: b.text.replace('指节泛白', '指节泛白，鼻尖一酸，眼眶泛起一层薄红'),
              }
            : b,
        ),
      },
    ],
  };

  it('前景/后景被合成进分镜正文（前景贴机位后、后景收在末尾）', () => {
    const eps = run(epWithLayers);
    const prompt = eps[0].shots[0].prompt;
    expect(prompt).toContain(
      '镜头1：中景固定，前景：村口土路边翻倒的竹筐虚化压住画面左下角，',
    );
    expect(prompt).toContain('，后景：半虚的茅屋屋檐与远处扬尘，黄昏侧光从右侧打来');
    // 锚点仍在最后
    expect(prompt.endsWith('保持面部特征稳定一致')).toBe(true);
  });

  it('视频提示词与分镜正文同源（含分层）', () => {
    const eps = run(epWithLayers);
    expect(eps[0].videoPrompt).toContain('前景：');
    expect(eps[0].videoPrompt).toContain('后景：');
  });

  it('layers 缺省 → 正文不含分层（向后兼容）', () => {
    const eps = run(episodeWithBeats);
    const prompt = eps[0].shots[0].prompt;
    expect(prompt).not.toContain('前景：');
    expect(prompt).not.toContain('后景：');
  });

  it('emotionWord 声明了但正文里没写 → 出口探针记「声明未落地」（只告警不改写）', () => {
    const spy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      run({
        ...epWithLayers,
        shots: [
          {
            ...epWithLayers.shots[0],
            emotionWord: '破防',
            beats: epWithLayers.shots[0].beats.map((b: any) => ({
              ...b,
              text: b.text.replace(/鼻尖一酸/g, '眉头一皱'),
            })),
          },
        ],
      });
      const lines = spy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(lines).toContain('情绪词统计');
      expect(lines).toContain('声明未落地=1');
    } finally {
      spy.mockRestore();
    }
  });

  it('emotionWord 出现在正文里 → 出口探针记「已写进正文」', () => {
    const spy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      run(epWithLayers);
      const lines = spy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(lines).toContain('已写进正文=1');
      expect(lines).toContain('画面分层统计');
      expect(lines).toContain('用前景=1');
    } finally {
      spy.mockRestore();
    }
  });
});
