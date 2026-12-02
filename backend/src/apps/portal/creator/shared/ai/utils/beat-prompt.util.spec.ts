/**
 * beat-prompt.util.spec.ts — 机位段合成单测
 *
 * 覆盖场景（对应 2026-11-12 实测失败链路）：
 * - beats 缺省/脏数据 → 逐字沿用原 prompt（向后兼容）
 * - beats 有效 → 合成为「镜头N：<景别>，<段1>，<具名景别>：<段2>…」
 * - 末尾易崩锚点必须仍在最后
 * - 第 1 段缺 camera → 不猜，沿用原文
 */
import {
  composePromptFromBeats,
  normalizeBeats,
  normalizeLayers,
  isNamedShot,
} from './beat-prompt.util';

describe('composePromptFromBeats（机位段 → 分镜提示词）', () => {
  it('beats 缺省时逐字沿用原 prompt（向后兼容）', () => {
    const p = '镜头1：中景固定，@角色:东施@挪过来，保持面部特征稳定一致';
    expect(composePromptFromBeats(undefined, 0, p)).toBe(p);
    expect(composePromptFromBeats([], 0, p)).toBe(p);
    expect(composePromptFromBeats('不是数组', 0, p)).toBe(p);
    expect(composePromptFromBeats([{ camera: '特写' }], 0, p)).toBe(p); // 无 text
    expect(composePromptFromBeats([null, 'x', { text: '' }], 0, p)).toBe(p);
  });

  it('合成为「镜头N：景别，段1，具名景别：段2」', () => {
    const out = composePromptFromBeats(
      [
        {
          scriptLine: '东施捂着胸口挪过来',
          camera: '中景固定',
          text: '【场景:村中大路】，@角色:东施-青年@捂着胸口挪过来',
        },
        {
          scriptLine: '几个挑担村妇迎面撞上，担子一撂把路堵住',
          camera: '过肩镜头',
          text: '远处几个挑担村妇迎面撞上，担子一撂把路堵住',
        },
        {
          scriptLine: '东施的脚步从拖沓到停住',
          camera: '特写',
          text: '东施-青年的脚步从拖沓一点点停住，指节泛白',
        },
      ],
      0,
      'fallback',
    );
    expect(out).toContain('镜头1：中景固定，');
    expect(out).toContain('，过肩镜头：远处几个挑担村妇迎面撞上，担子一撂把路堵住');
    expect(out).toContain('，特写：东施-青年的脚步从拖沓一点点停住，指节泛白');
    // 三段都在（这是 5 轮都没实现的目标形态）
    expect(out.split('，').length).toBeGreaterThanOrEqual(3);
  });

  it('镜头序号用分镜在片段内的真实下标', () => {
    const out = composePromptFromBeats(
      [{ camera: '近景固定', text: '手指抠紧衣襟' }],
      2,
      'fallback',
    );
    expect(out.startsWith('镜头3：')).toBe(true);
  });

  it('末尾易崩锚点仍在最后', () => {
    const out = composePromptFromBeats(
      [
        { camera: '中景固定', text: '@角色:东施@挪过来' },
        { camera: '特写', text: '手指抠紧衣襟，保持面部特征稳定一致' },
      ],
      0,
      'fallback',
    );
    expect(out.endsWith('保持面部特征稳定一致')).toBe(true);
    expect(out.indexOf('特写：')).toBeLessThan(
      out.indexOf('保持面部特征稳定一致'),
    );
  });

  it('第 1 段缺 camera → 用「中景」兜底合成（2026-11-12 复核修正）', () => {
    // 旧行为是"不猜、整镜沿用原文"——但新契约下模型不写 prompt，
    // 沿用原文 = 正文变成服务层占位符「场景描述」= 这一镜的内容全丢。
    const out = composePromptFromBeats(
      [
        { text: '@角色:东施@挪过来' },
        { camera: '特写', text: '手指抠紧衣襟' },
      ],
      0,
      '场景描述',
    );
    expect(out).toContain('镜头1：中景，');
    expect(out).toContain('@角色:东施@挪过来');
    expect(out).toContain('，特写：手指抠紧衣襟');
    expect(out).not.toBe('场景描述');
  });

  it('后续段缺 camera 时兜底成「中景」（内容不丢）', () => {
    const out = composePromptFromBeats(
      [
        { camera: '中景固定', text: '@角色:东施@挪过来' },
        { text: '手指抠紧衣襟' },
      ],
      0,
      'fallback',
    );
    expect(out).toContain('中景：手指抠紧衣襟');
  });

  it('camera 里的「镜头N：」前缀被剥掉（下游按镜头序号切时间线）', () => {
    const out = composePromptFromBeats(
      [
        { camera: '镜头1：中景固定', text: '@角色:东施@挪过来' },
        { camera: '镜头2：特写', text: '手指抠紧衣襟' },
      ],
      0,
      'fallback',
    );
    expect(out).not.toContain('镜头2：');
    expect(out).toContain('特写：手指抠紧衣襟');
  });

  it('normalizeBeats 过滤脏数据但保留 scriptLine', () => {
    const segs = normalizeBeats([
      { scriptLine: ' A句 ', camera: ' 特写 ', text: ' 内容 ' },
      { scriptLine: 'B句' },
      null,
      { text: '无 camera 段' },
    ]);
    expect(segs.length).toBe(2);
    expect(segs[0]).toEqual({ scriptLine: 'A句', camera: '特写', text: '内容' });
    expect(segs[1].camera).toBe('');
  });

  it('isNamedShot 识别具名景别', () => {
    expect(isNamedShot('过肩镜头')).toBe(true);
    expect(isNamedShot('特写')).toBe(true);
    expect(isNamedShot('中景固定')).toBe(true); // 含「中景」
    expect(isNamedShot('随便写的东西')).toBe(false);
  });
});

/**
 * 画面分层（2026-11-12 新增）
 *
 * 背景：实测那次产出里提示词**已经**包含「画面分层」整节，但 29 个分镜里
 * 含「前景」「后景」「虚化」的 = 0 个 ⇒ 祈使句无效，**必须给模型一个字段槽位**。
 */
describe('normalizeLayers + 分层注入', () => {
  it('normalizeLayers 过滤脏数据；两层都空时返回 null', () => {
    expect(normalizeLayers(undefined)).toBeNull();
    expect(normalizeLayers(null)).toBeNull();
    expect(normalizeLayers('不是对象')).toBeNull();
    expect(normalizeLayers({})).toBeNull();
    expect(normalizeLayers({ foreground: '', background: '  ' })).toBeNull();
    expect(normalizeLayers({ foreground: '竹筐', background: 123 })).toEqual({
      foreground: '竹筐',
      background: '',
    });
  });

  it('normalizeLayers 去尾部标点与空白', () => {
    expect(
      normalizeLayers({ foreground: '  竹筐虚化压住画面左下角。 ', background: '半虚的茅屋，' }),
    ).toEqual({ foreground: '竹筐虚化压住画面左下角', background: '半虚的茅屋' });
  });

  it('前景贴机位之后、主体之前；后景收在末尾、锚点仍在最后', () => {
    const out = composePromptFromBeats(
      [
        { camera: '中景固定', text: '@角色:东施@捂着胸口挪过来' },
        { camera: '特写', text: '手指抠紧衣襟，保持面部特征稳定一致' },
      ],
      0,
      'fallback',
      { foreground: '竹筐虚化压住画面左下角', background: '半虚的茅屋与扬尘' },
    );
    expect(out.startsWith('镜头1：中景固定，前景：竹筐虚化压住画面左下角，')).toBe(true);
    expect(out).toContain('，后景：半虚的茅屋与扬尘');
    expect(out.endsWith('保持面部特征稳定一致')).toBe(true);
    // 后景在锚点之前
    expect(out.indexOf('后景：')).toBeLessThan(
      out.indexOf('保持面部特征稳定一致'),
    );
  });

  it('前景留空 → 不注入「前景：」（2026-11-12：前景是"要不要用"的决策，不是每镜必配）', () => {
    const out = composePromptFromBeats(
      [
        { camera: '近景缓慢推近', text: '@角色:林晚@背抵门板，眼眶泛红' },
        { camera: '特写', text: '手指攥紧毛衣下摆，保持面部特征稳定一致' },
      ],
      0,
      'fallback',
      { foreground: '', background: '化成一片暖黄光斑' },
    );
    expect(out).not.toContain('前景：');
    expect(out).toContain('后景：化成一片暖黄光斑');
    expect(out.startsWith('镜头1：近景缓慢推近，')).toBe(true);
  });

  it('正文里已有「前景：/后景：」时不重复注入（防两层互相矛盾）', () => {
    const out = composePromptFromBeats(
      [{ camera: '中景固定', text: '主体动作，后景：模型自己写的后景，保持面部特征稳定一致' }],
      0,
      'fallback',
      { foreground: '竹筐压住左下角', background: '注入的后景' },
    );
    expect((out.match(/后景：/g) || []).length).toBe(1);
    expect(out).toContain('模型自己写的后景');
    expect(out).not.toContain('注入的后景');
  });

  it('前景写在**第 2 段**时也不重复注入（2026-11-21 复审：去重口径须与后景一致查全部段）', () => {
    const out = composePromptFromBeats(
      [
        { camera: '中景固定', text: '@角色:林晚@背抵门板，眼眶泛红，保持面部特征稳定一致' },
        { camera: '特写', text: '前景：模型自己写的前景，胸口的手从捂住变成抠紧，保持面部特征稳定一致' },
      ],
      0,
      'fallback',
      { foreground: '竹筐压住左下角', background: '注入的后景' },
    );
    // 只应出现模型自己写的那一份前景
    expect((out.match(/前景：/g) || []).length).toBe(1);
    expect(out).toContain('模型自己写的前景');
    expect(out).not.toContain('竹筐压住左下角');
  });

  it('normalizeLayers 剥掉值里自带的「前景：」「后景：」前缀', () => {
    expect(
      normalizeLayers({ foreground: '前景：竹筐虚化压住画面左下角', background: '后景：半虚的茅屋' }),
    ).toEqual({ foreground: '竹筐虚化压住画面左下角', background: '半虚的茅屋' });
  });

  it('情绪词兜底注入：声明了却没写进正文 ⇒ 注入最后一段（锚点仍在最后）', () => {
    const out = composePromptFromBeats(
      [
        { camera: '中景固定', text: '@角色:林晚@背抵门板，眼眶泛红' },
        { camera: '特写', text: '手指攥紧毛衣下摆，保持面部特征稳定一致' },
      ],
      0,
      'fallback',
      null,
      '鼻尖一酸',
    );
    expect(out).toContain('鼻尖一酸');
    expect(out.endsWith('保持面部特征稳定一致')).toBe(true);
    // 注入在最后一段末尾、锚点之前
    expect(out.indexOf('鼻尖一酸')).toBeLessThan(
      out.indexOf('保持面部特征稳定一致'),
    );
  });

  it('情绪词兜底注入：有「结束于」时插在它前面（读作"…鼻尖一酸，结束于X的…"）', () => {
    const out = composePromptFromBeats(
      [{ camera: '近景缓慢推近', text: '@角色:林晚@的嘴角松开，结束于手指垂下，保持面部特征稳定一致' }],
      0,
      'fallback',
      null,
      '鼻尖一酸',
    );
    expect(out).toContain('鼻尖一酸，结束于');
    expect(out.endsWith('保持面部特征稳定一致')).toBe(true);
  });

  it('情绪词兜底注入：正文里已经有 ⇒ 不重复注入', () => {
    const out = composePromptFromBeats(
      [{ camera: '近景缓慢推近', text: '@角色:林晚@鼻尖一酸，保持面部特征稳定一致' }],
      0,
      'fallback',
      null,
      '鼻尖一酸',
    );
    expect((out.match(/鼻尖一酸/g) || []).length).toBe(1);
  });

  it('layers 缺省 → 正文与改动前逐字相同（向后兼容）', () => {
    const beats = [
      { camera: '中景固定', text: '@角色:东施@挪过来' },
      { camera: '特写', text: '手指抠紧衣襟，保持面部特征稳定一致' },
    ];
    expect(composePromptFromBeats(beats, 0, 'fallback')).toBe(
      composePromptFromBeats(beats, 0, 'fallback', null),
    );
    expect(composePromptFromBeats(beats, 0, 'fallback', { foreground: '', background: '' })).toBe(
      composePromptFromBeats(beats, 0, 'fallback'),
    );
  });

  it('beats 不可用时，layers 不生效（逐字沿用原文）', () => {
    const p = '镜头1：中景固定，@角色:东施@挪过来';
    expect(
      composePromptFromBeats(undefined, 0, p, { foreground: '竹筐', background: '茅屋' }),
    ).toBe(p);
  });
});

describe('合成清理：锚点残片与机位复述（2026-12-01 电影叙事实测）', () => {
  const bg = { foreground: '', background: '堂屋深处的白墙，白炽灯从上方照下来' };

  it('锚点前带「保持」而白名单原文不含 ⇒ 不再留下「保持，」残片', () => {
    // 白名单里「两人位置关系固定，左右不互换」不带「保持」，模型却照习惯写了「保持两人…」
    const out = composePromptFromBeats(
      [{ camera: '中景固定', text: '@角色:沈川@站在门口，堂屋里的灯发出细细的电流声，保持两人位置关系固定，左右不互换' }],
      0,
      '',
      bg,
    );
    expect(out).toBe(
      '镜头1：中景固定，@角色:沈川@站在门口，堂屋里的灯发出细细的电流声，后景：堂屋深处的白墙，白炽灯从上方照下来，两人位置关系固定，左右不互换',
    );
    expect(out).not.toContain('保持，');
  });

  it('连写两条锚点 ⇒ 两条都保留并固定在正文最后，中间没有残片', () => {
    const out = composePromptFromBeats(
      [{ camera: '中景固定', text: '@角色:沈玉@蹲在炭盆前，窗外雪落在窗纸上，保持面部特征稳定一致，保持手部结构正常，五指分明' }],
      0,
      '',
      bg,
    );
    expect(out).toBe(
      '镜头1：中景固定，@角色:沈玉@蹲在炭盆前，窗外雪落在窗纸上，后景：堂屋深处的白墙，白炽灯从上方照下来，保持面部特征稳定一致，手部结构正常，五指分明',
    );
    expect(out.endsWith('保持面部特征稳定一致，手部结构正常，五指分明')).toBe(true);
  });

  it('单条带「保持」的锚点：行为与改动前一致（锚点仍在最后，前文不多不少）', () => {
    const out = composePromptFromBeats(
      [{ camera: '近景固定', text: '拇指在木尺的铅笔道上蹭了两下，保持手部结构正常，五指分明' }],
      0,
      '',
      bg,
    );
    expect(out).toBe(
      '镜头1：近景固定，拇指在木尺的铅笔道上蹭了两下，后景：堂屋深处的白墙，白炽灯从上方照下来，手部结构正常，五指分明',
    );
  });

  it('正文里以「保持」作动词结尾的句子不被误剥（只有紧贴锚点的那一个「保持」被摘掉）', () => {
    const out = composePromptFromBeats(
      [{ camera: '中景固定', text: '沈川扶住门框保持平衡，保持面部特征稳定一致' }],
      0,
      '',
      bg,
    );
    expect(out).toBe(
      '镜头1：中景固定，沈川扶住门框保持平衡，后景：堂屋深处的白墙，白炽灯从上方照下来，保持面部特征稳定一致',
    );
  });

  it('text 开头复述了机位 ⇒ 只留系统拼的那一个', () => {
    expect(
      composePromptFromBeats([{ camera: '大特写固定', text: '大特写固定，画面只装得下一只手与那方砚台' }], 0, ''),
    ).toBe('镜头1：大特写固定，画面只装得下一只手与那方砚台');
    // 用冒号分隔的复述
    expect(
      composePromptFromBeats([{ camera: '中景固定', text: '中景固定：与上一镜同一机位' }], 0, ''),
    ).toBe('镜头1：中景固定，与上一镜同一机位');
    // 第 2 段起复述具名景别
    expect(
      composePromptFromBeats(
        [
          { camera: '中景固定', text: '樟木箱前' },
          { camera: '过肩镜头', text: '过肩镜头，越过前景人物的肩' },
        ],
        0,
        '',
      ),
    ).toBe('镜头1：中景固定，樟木箱前，过肩镜头：越过前景人物的肩');
  });

  it('text 开头不是机位 ⇒ 一字不动（不以「中景」等词开头的正常描述不受影响）', () => {
    expect(
      composePromptFromBeats([{ camera: '中景固定', text: '中景里两个人隔着箱子' }], 0, ''),
    ).toBe('镜头1：中景固定，中景里两个人隔着箱子');
    // 开头是别的景别词，与本段 camera 不同 ⇒ 不剥（那是内容，不是复述）
    expect(
      composePromptFromBeats([{ camera: '中景固定', text: '特写般的桌面' }], 0, ''),
    ).toBe('镜头1：中景固定，特写般的桌面');
  });
});

describe('合成清理：边界探针（2026-12-01 复核时逐条跑过）', () => {
  const bg = { foreground: '', background: '堂屋深处的白墙' };
  const one = (text: string, layers = bg) =>
    composePromptFromBeats([{ camera: '中景固定', text }], 0, '', layers);

  it('正文恰好以光杆「保持」结尾 ⇒ 不把它当锚点前缀删掉', () => {
    expect(one('沈川扶着门框，姿势一直保持，保持面部特征稳定一致')).toBe(
      '镜头1：中景固定，沈川扶着门框，姿势一直保持，后景：堂屋深处的白墙，保持面部特征稳定一致',
    );
    expect(one('沈川扶着门框，姿势一直保持，保持面部特征稳定一致，保持手部结构正常，五指分明')).toBe(
      '镜头1：中景固定，沈川扶着门框，姿势一直保持，后景：堂屋深处的白墙，保持面部特征稳定一致，手部结构正常，五指分明',
    );
  });

  it('连写两三条锚点（含以「保持」开头的在后）⇒ 全部保留并固定在最后，顺序不变', () => {
    expect(one('两人站着，保持两人位置关系固定，左右不互换，保持面部特征稳定一致')).toBe(
      '镜头1：中景固定，两人站着，后景：堂屋深处的白墙，两人位置关系固定，左右不互换，保持面部特征稳定一致',
    );
    expect(
      one('光落在两人身上，保持面部特征稳定一致，保持两人位置关系固定，左右不互换，运动模糊自然，肢体不扭曲'),
    ).toBe(
      '镜头1：中景固定，光落在两人身上，后景：堂屋深处的白墙，保持面部特征稳定一致，两人位置关系固定，左右不互换，运动模糊自然，肢体不扭曲',
    );
  });

  it('锚点不在文本末尾（写在段首 / 句中）⇒ 不切，正文原样保留（旧实现会把整镜正文丢掉或重排）', () => {
    expect(one('保持面部特征稳定一致；沈川站在门口，灯光很亮，他扶着门框')).toBe(
      '镜头1：中景固定，保持面部特征稳定一致；沈川站在门口，灯光很亮，他扶着门框，后景：堂屋深处的白墙',
    );
    expect(one('保持面部特征稳定一致，沈川站在门口')).toBe(
      '镜头1：中景固定，保持面部特征稳定一致，沈川站在门口，后景：堂屋深处的白墙',
    );
    // 锚点后跟句号仍算在末尾
    expect(one('沈川站在门口，保持面部特征稳定一致。')).toBe(
      '镜头1：中景固定，沈川站在门口，后景：堂屋深处的白墙，保持面部特征稳定一致',
    );
  });

  it('整段只有锚点 ⇒ 与改动前一样得到空正文（没有内容可留）', () => {
    expect(one('保持面部特征稳定一致')).toBe('');
  });

  it('机位复述连写两三遍 ⇒ 全部剥掉，只留系统拼的那一个', () => {
    expect(
      composePromptFromBeats([{ camera: '大特写固定', text: '大特写固定，大特写固定，画面只装得下一只手' }], 0, ''),
    ).toBe('镜头1：大特写固定，画面只装得下一只手');
    // camera 含正则元字符：按字面匹配
    expect(composePromptFromBeats([{ camera: '中景(固定)', text: '中景(固定)，沈川站着' }], 0, '')).toBe(
      '镜头1：中景(固定)，沈川站着',
    );
    expect(composePromptFromBeats([{ camera: '近景 CU', text: '近景 CU：沈川站着' }], 0, '')).toBe(
      '镜头1：近景 CU，沈川站着',
    );
  });

  it('整段只有机位、没有内容 ⇒ 不剥（再剥就空了），行为与改动前一致', () => {
    expect(composePromptFromBeats([{ camera: '中景固定', text: '中景固定' }], 0, '')).toBe(
      '镜头1：中景固定，中景固定',
    );
  });

  it('锚点固定在最后的约束在多段 / 情绪词兜底 / 付费短剧写法下仍成立', () => {
    // 付费短剧：带情绪词 + 范文写法「保持两人位置关系固定，左右不互换」
    const out = composePromptFromBeats(
      [
        { camera: '中景固定', text: '东施站在村口，手上的活停了' },
        { camera: '特写', text: '手指抠紧衣襟，保持两人位置关系固定，左右不互换' },
      ],
      0,
      '',
      { foreground: '半截土墙虚化压住画面左缘', background: '村口的土路' },
      '下颌绷紧',
    );
    expect(out.startsWith('镜头1：中景固定，前景：半截土墙虚化压住画面左缘，东施站在村口，手上的活停了')).toBe(true);
    // 情绪词没写进正文 ⇒ 兜底注入最后一段（锚点之前）
    expect(out).toContain('下颌绷紧');
    expect(out.endsWith('，后景：村口的土路，两人位置关系固定，左右不互换')).toBe(true);
  });
});
