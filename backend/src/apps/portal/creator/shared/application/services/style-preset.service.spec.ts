/**
 * StylePresetService 画风素材 md 读取 + 分解兜底 单测（2026-11-27 架构改造）
 *
 * 覆盖：
 * 1. resolveArtStylePrompts：读 md、解析正向/负向两节、进程缓存
 * 2. resolveStyleAssetTexts：5 素材正向（video 不进分解）
 * 3. applyStyleAssetFallback：
 *    - LLM 原文附加（含正向全文）⇒ 不重复追加
 *    - 已融合（命中渲染态锚词）⇒ 不追加
 *    - 缺失 ⇒ 追加正向原文（幂等）
 *    - 顶层附带 styleNegatives（六素材）
 */
import { StylePresetService } from './style-preset.service';

describe('StylePresetService 画风素材 md + 分解兜底', () => {
  let svc: StylePresetService;

  beforeEach(() => {
    svc = new StylePresetService();
  });

  it('resolveArtStylePrompts：读取志怪邵氏 6 素材 md，正向含渲染态锚词、负向非空', () => {
    const prompts = svc.resolveArtStylePrompts('anime_liaozhai_shaw_cel');
    expect(Object.keys(prompts).sort()).toEqual(
      ['avatar', 'prop', 'portrait', 'scene', 'video', 'views'].sort(),
    );
    // 头像：三渲二锚 + 无影调词（词类分流守卫）
    expect(prompts.avatar.positive).toContain('三渲二');
    expect(prompts.avatar.positive).not.toContain('胶片颗粒');
    expect(prompts.avatar.positive).not.toContain('暗角');
    // 场景：影调词正确归宿
    expect(prompts.scene.positive).toContain('邵氏老港片胶片质感');
    // 负向非空
    expect(prompts.avatar.negative).toContain('photorealistic');
  });

  it('resolveArtStylePrompts：未知画风返回空对象（不抛错）', () => {
    expect(svc.resolveArtStylePrompts('not_exists_style')).toEqual({});
    expect(svc.resolveStyleAssetTexts('')).toEqual({
      avatar: '',
      views: '',
      portrait: '',
      scene: '',
      prop: '',
    });
  });

  it('resolveStyleAssetTexts：只含 5 个图片素材（video 不进分解注入）', () => {
    const texts = svc.resolveStyleAssetTexts('anime_liaozhai_shaw_cel');
    expect(Object.keys(texts).sort()).toEqual(
      ['avatar', 'prop', 'portrait', 'scene', 'views'].sort(),
    );
    expect(texts.avatar).toContain('三渲二');
  });

  describe('applyStyleAssetFallback', () => {
    const STYLE = 'anime_liaozhai_shaw_cel';
    const positive =
      new StylePresetService().resolveArtStylePrompts(STYLE).avatar.positive;

    it('字段缺失画风（无原文且无锚词）⇒ 追加正向原文', () => {
      const result = svc.applyStyleAssetFallback(
        {
          characters: [{ avatarPrompt: '中年古装男人大头照，参考车保罗面部特征' }],
          portraits: [],
          scenes: [],
          props: [],
        },
        STYLE,
      );
      expect(result.characters[0].avatarPrompt).toContain('中年古装男人大头照');
      expect(result.characters[0].avatarPrompt).toContain('三渲二卡通渲染');
    });

    it('已融合（命中渲染态锚词「三渲二」）⇒ 不重复追加', () => {
      const prompt = '狐妖妇人头部特写，面部呈三渲二卡通渲染质感';
      const result = svc.applyStyleAssetFallback(
        { characters: [{ avatarPrompt: prompt }], portraits: [], scenes: [], props: [] },
        STYLE,
      );
      expect(result.characters[0].avatarPrompt).toBe(prompt);
    });

    it('LLM 原文附加（含正向全文）⇒ 不追加', () => {
      const result = svc.applyStyleAssetFallback(
        { characters: [{ avatarPrompt: `角色描述，${positive}` }], portraits: [], scenes: [], props: [] },
        STYLE,
      );
      expect((result.characters[0].avatarPrompt.match(/三渲二/g) || []).length).toBe(
        (positive.match(/三渲二/g) || []).length,
      );
    });

    it('幂等：二次执行不再追加', () => {
      const first = svc.applyStyleAssetFallback(
        { characters: [{ avatarPrompt: '中年男人大头照' }], portraits: [], scenes: [], props: [] },
        STYLE,
      );
      const second = svc.applyStyleAssetFallback(first, STYLE);
      expect(second.characters[0].avatarPrompt).toBe(
        first.characters[0].avatarPrompt,
      );
    });

    it('五素材字段分别写入对应画风；顶层附带 styleNegatives 六键', () => {
      const result = svc.applyStyleAssetFallback(
        {
          characters: [{ avatarPrompt: '某角色', imagePrompt: '某角色全身' }],
          portraits: [{ prompt: '某形象照' }],
          scenes: [{ imagePrompt: '某场景' }],
          props: [{ imagePrompt: '某道具' }],
        },
        STYLE,
      );
      expect(result.characters[0].avatarPrompt).toContain('三渲二卡通渲染（cel-shading）');
      expect(result.characters[0].avatarPrompt).toContain('低饱和传统矿物色彩');
      expect(result.characters[0].imagePrompt).toContain('体块明暗分明');
      expect(result.portraits[0].prompt).toContain('服装块面明暗');
      expect(result.scenes[0].imagePrompt).toContain('邵氏老港片胶片质感');
      expect(result.props[0].imagePrompt).toContain('干净色块与轮廓');
      expect(Object.keys(result.styleNegatives).sort()).toEqual(
        ['avatar', 'prop', 'portrait', 'scene', 'video', 'views'].sort(),
      );
      expect(result.styleNegatives.avatar).toContain('photorealistic');
    });

    it('形象照挂在角色下（characters[].portraits[].prompt）同样兜底（三轮核查修复）', () => {
      const result = svc.applyStyleAssetFallback(
        { characters: [{ avatarPrompt: '某角色含三渲二', imagePrompt: '某全身含三渲二', portraits: [{ name: '居家照', prompt: '黑色吊带睡衣' }] }] },
        STYLE,
      );
      expect(result.characters[0].portraits[0].prompt).toContain('黑色吊带睡衣');
      expect(result.characters[0].portraits[0].prompt).toContain('三渲二卡通渲染（cel-shading）');
    });

    it('hasStyleAnchor：按渲染态锚词判定（三渲二画风命中「三渲二」/「cel-shading」）', () => {
      expect(svc.hasStyleAnchor('面部呈三渲二块面明暗', STYLE)).toBe(true);
      expect(svc.hasStyleAnchor('只有事实描述没有画风', STYLE)).toBe(false);
      expect(svc.hasStyleAnchor('任意', 'not_exists_style')).toBe(false);
    });

    it('artStyle 为空/无 md ⇒ 原样返回（只加空 styleNegatives 骨架）', () => {
      const input = { characters: [{ avatarPrompt: '某角色' }] };
      const result = svc.applyStyleAssetFallback(input, 'not_exists_style');
      expect(result.characters[0].avatarPrompt).toBe('某角色');
    });
  });
});
