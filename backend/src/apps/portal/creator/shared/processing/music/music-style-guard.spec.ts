import {
  isAncientChinaContext,
  sanitizeAncientPrompt,
  containsWesternTerms,
} from './music-style-guard';

describe('music-style-guard（中国古代题材：禁用西方乐器）', () => {
  it('识别中国古代题材（故事背景优先，梗概兜底）', () => {
    // 故事背景明确 → 以它为准
    expect(
      isAncientChinaContext({ era: { name: '唐朝长安', year: '712-756' } }),
    ).toBe(true);
    expect(
      isAncientChinaContext({ era: { name: '民国上海滩', year: '1937-1945' } }),
    ).toBe(false);
    expect(isAncientChinaContext({ era: { name: '当代都市' } })).toBe(false);
    // 故事背景缺失 → 用梗概/题材推断
    expect(isAncientChinaContext({ fallback: { summary: '仙侠修真' } })).toBe(true);
    expect(isAncientChinaContext({ fallback: { genre: '宫斗宅斗' } })).toBe(true);
    expect(isAncientChinaContext({ fallback: { summary: '现代都市' } })).toBe(false);
    expect(isAncientChinaContext({})).toBe(false);
  });

  it('故事背景与梗概冲突时以故事背景为准', () => {
    // 民国背景 + 梗概里出现"聊斋/丑狐" → 仍是近代
    expect(
      isAncientChinaContext({
        era: { name: '民国上海滩', year: '1937-1945' },
        fallback: { summary: '书生穆生与丑狐的夜谈，绣楼与媒婆' },
      }),
    ).toBe(false);
    // 清朝背景 + 梗概里出现"民国" → 仍是古代
    expect(
      isAncientChinaContext({
        era: { name: '清末苏州', year: '1890-1911' },
        fallback: { summary: '民国风评书里的老案子' },
      }),
    ).toBe(true);
  });

  it('民国=近代：含茶馆/戏台/节日等泛化物象也不判成古代', () => {
    // 民国故事里同样有茶馆/戏台/中秋/客栈 —— 这些不能把民国拉进古代
    expect(
      isAncientChinaContext({
        era: {
          name: '民国上海滩',
          year: '1937-1945',
          location: '中国·上海租界',
          culture: '摩登Jazz、留声机、评弹与老式茶馆并存',
        },
      }),
    ).toBe(false);
    // 纯古代故事里的茶馆/戏台 → 古代
    expect(
      isAncientChinaContext({
        era: { name: '唐朝长安' },
        fallback: { summary: '酒楼茶馆，元宵灯会' },
      }),
    ).toBe(true);
  });

  it('聊斋类古代怪谈（丑狐/书生/绣楼）→ 古代（无故事背景时按梗概推断）', () => {
    expect(
      isAncientChinaContext({
        fallback: {
          genre: '民间怪谈',
          summary: '冬夜破屋，穷书生穆生被债主堵门，灰黑斗篷的丑狐推门进来',
        },
      }),
    ).toBe(true);
  });

  it('把西方乐器替换为同功能中式乐器（语句保持通顺）', () => {
    const r = sanitizeAncientPrompt(
      'minimal cinematic piano, sparse sustained strings, slow 70 BPM, contemplative, warm analog, wide hall reverb',
    );
    console.log('CLEANED:', r.cleaned);
    console.log('REPLACED:', r.replaced);
    expect(r.cleaned).not.toMatch(/\bpiano\b/i);
    expect(r.cleaned).not.toMatch(/\bstrings\b/i);
    expect(r.cleaned).toMatch(/guzheng/);
    expect(r.cleaned).toMatch(/erhu/);
    expect(r.cleaned).not.toMatch(/,\s*,/);
  });

  it('保留中国传统乐器与竹笛（不误伤）', () => {
    const r = sanitizeAncientPrompt(
      'guzheng and bamboo flute, pentatonic melody, slow free-tempo, ancient courtyard echo',
    );
    console.log('KEPT:', r.cleaned, r.replaced);
    expect(r.cleaned).toMatch(/guzheng/);
    expect(r.cleaned).toMatch(/bamboo flute/);
    expect(r.replaced).toHaveLength(0);
  });

  it('剔除爵士/EDM 等西方风格词', () => {
    const r = sanitizeAncientPrompt(
      'jazz swing trio with muted trumpet, brushed kit, 120 BPM, energetic, bright, big band hall',
    );
    console.log('JAZZ CLEANED:', r.cleaned, '| removed:', r.removed, '| replaced:', r.replaced);
    expect(r.cleaned).not.toMatch(/jazz|swing|trumpet|brushed/i);
    expect(r.removed.length + r.replaced.length).toBeGreaterThan(0);
  });

  it('残留检测：替换后仍含未知西方词时判定为需兜底', () => {
    expect(containsWesternTerms('guzheng, erhu, pipa, pentatonic')).toBe(false);
    expect(containsWesternTerms('grand piano and cello')).toBe(true);
  });
});
