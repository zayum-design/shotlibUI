import { auditAndFixTags } from './music-tags-guard';

describe('music-tags-guard（ACE-Step tags 体检与修复）', () => {
  it('缺发音与质感句 → 自动追加（实测不加 rough 差 37%）', () => {
    const r = auditAndFixTags(
      'Chinese period film underscore, solo dizi airy and sparing, slow free-tempo rubato, bleak and restrained',
    );
    expect(r.tags).toContain('clean articulate attacks');
    expect(r.tags).toContain('short clear note releases');
    expect(r.tags).toContain('no harsh overtones');
    expect(r.issues.length).toBeGreaterThan(0);
  });

  it('分段标签 → 剥离（实测质心飙到 1037Hz）', () => {
    const r = auditAndFixTags(
      'Tone: warm, Delivery: clean articulate attacks, short clear note releases',
    );
    expect(r.tags).not.toMatch(/Tone:|Delivery:/i);
  });

  it('长音词 / 刺耳音色词 / 编曲层次 → 删除', () => {
    const r = auditAndFixTags(
      'cinematic underscore, sustained strings, piercing lead, with bass and drums, clean articulate attacks',
    );
    expect(r.tags).not.toMatch(/sustained/i);
    expect(r.tags).not.toMatch(/piercing/i);
    expect(r.tags).not.toMatch(/with bass and drums/i);
  });

  it('数字参数与具体调性 → 删除（与独立节点参数打架）', () => {
    const r = auditAndFixTags(
      'Chinese period underscore, D minor, 66 BPM, slow, clean articulate attacks',
    );
    expect(r.tags).not.toMatch(/66\s*BPM/i);
    expect(r.tags).not.toMatch(/D minor/i);
  });

  it('空 tags → 兜底（空 tags 只能出噪声）', () => {
    const r = auditAndFixTags('');
    expect(r.tags.length).toBeGreaterThan(0);
    expect(r.fixed).toBe(true);
  });

  it('合规 tags → 不改动（只做体检）', () => {
    const good =
      'Chinese period film underscore, solo dizi airy and sparing, slow free-tempo rubato, ' +
      'bleak and restrained, dry narrow wooden room tone, clean articulate attacks, ' +
      'short clear note releases, no harsh overtones';
    const r = auditAndFixTags(good);
    expect(r.tags).toBe(good);
    expect(r.fixed).toBe(false);
  });
});
