/**
 * ai-model.service.scene-reference.spec.ts — 片段「场景引用」确定性兜底修复 单测
 *
 * 背景（2026-11-07 用户实测「参考场景图没有了」）：
 * 存在**整集没有【场景:】标记**的片段，且 shot 里连场景名都没提
 * → 提交视频时该片段**一张场景参考图都没有**（画面与项目场景设定脱节）。
 *
 * 后端 enrich 阶段新增确定性兜底：shot 级无场景引用时，
 * 从该片段的首尾帧/简介按**场景名**回捞一个，注入到第一个分镜并同步 videoPrompt。
 * 本测试锁住这条兜底（含幂等性与兜不到时不污染产物）。
 */
import { PromptLoaderService } from './services/prompt-loader.service';
import { AIModelService } from './ai-model.service';

const loader = new PromptLoaderService();
const service = new AIModelService(null as any, loader, null as any);

const SCENE_NAME = '林家客厅（深夜暖灯）';
const SCENE_ID = 's1';

const scenes = [{ id: SCENE_ID, name: SCENE_NAME, description: '测试场景' }];

/** 一个「整集漏标场景」的片段：shot 里既无标记也无场景名，只有首帧提到场景 */
const leakyEpisode = {
  title: '片段1：证件特写',
  description: '大特写结婚证上的名字。',
  shots: [
    {
      duration: 5,
      shotType: 'close_up',
      prompt:
        '大特写缓慢推近，证页上的两个名字清晰可辨，纸张纹理在暖光下泛黄。',
    },
  ],
  firstFramePrompt: '中景，【场景:林家客厅（深夜暖灯）】暖黄灯光斜照茶几上的两本证件。',
};

const build = (ep: any) => JSON.stringify({ episodes: [ep] });

const run = (ep: any, sceneList: any[] = scenes) =>
  service.finalizeGeneratedEpisodes(build(ep), {
    script: '测试剧本',
    scenes: sceneList,
  } as any);

describe('片段场景引用兜底（ensureEpisodeSceneReference）', () => {
  it('shot 级已有场景标记 → 不重复注入（幂等）', () => {
    const eps = run({
      ...leakyEpisode,
      shots: [
        {
          ...leakyEpisode.shots[0],
          prompt: '中景，【场景:林家客厅（深夜暖灯）】暖黄灯光斜照茶几。',
        },
      ],
    });
    const prompt = eps[0].shots[0].prompt;
    expect(prompt).toContain('【场景:');
    expect(prompt.match(/【场景/g)!.length).toBe(1);
  });

  it('shot 级无场景引用 → 从首帧回捞场景名并补进第一个分镜', () => {
    const eps = run(leakyEpisode);
    const prompt = eps[0].shots[0].prompt;
    expect(prompt).toContain('【场景:');
    expect(prompt).toContain(SCENE_NAME);
    // 补的是带 id 的标记形态，前端可按 id 直接关联场景图
    expect(prompt).toContain(`scene-id="${SCENE_ID}"`);
    // 原有分镜内容不能丢
    expect(prompt).toContain('大特写缓慢推近');
  });

  it('补标记时同步 videoPrompt（否则视频正文与分镜不一致）', () => {
    const eps = run(leakyEpisode);
    expect(eps[0].videoPrompt).toContain('【场景:');
    expect(eps[0].videoPrompt).toContain(SCENE_NAME);
  });

  it('首尾帧都没提场景、但简介提了 → 也能从简介回捞', () => {
    const eps = run({
      ...leakyEpisode,
      firstFramePrompt: '中景，暖黄灯光斜照茶几上的两本证件。',
      lastFramePrompt: '',
      description: `林家客厅（深夜暖灯）内，两本证件摊在茶几上。`,
    });
    expect(eps[0].shots[0].prompt).toContain(SCENE_NAME);
  });

  it('整集（含首尾帧/简介）都提不到场景名 → 不注入、不污染产物', () => {
    const eps = run({
      ...leakyEpisode,
      firstFramePrompt: '中景，暖黄灯光斜照茶几上的两本证件。',
      lastFramePrompt: '特写，证页边缘。',
      description: '大特写结婚证上的名字。',
    });
    expect(eps[0].shots[0].prompt).not.toContain('【场景:');
    expect(eps[0].shots[0].prompt).toContain('大特写缓慢推近');
  });

  it('场景列表为空 → 不注入（无场景可关联时保持原样）', () => {
    const eps = run(leakyEpisode, []);
    expect(eps[0].shots[0].prompt).not.toContain('【场景:');
  });

  it('长场景名优先命中（不会用短名误匹配）', () => {
    const eps = run(leakyEpisode, [
      { id: 's2', name: '客厅', description: '短名场景' },
      { id: 's1', name: SCENE_NAME, description: '长名场景' },
    ]);
    // 首帧写的是长名 → 必须命中长名（id=s1），不能被短名「客厅」抢先
    expect(eps[0].shots[0].prompt).toContain(`scene-id="${SCENE_ID}"`);
    expect(eps[0].shots[0].prompt).not.toContain('scene-id="s2"');
  });
});
