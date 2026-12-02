/**
 * openh3-client 单元测试(2026-10-28)
 * 覆盖:标签重编号边界 / brief 响应解析形态 / 资产上传去重与失败分类 / 图片下载校验。
 * 与 minimaxh3-ir.service 的重试/中止链路解耦(那部分由既有循环保证,本文件只测协议层)。
 */
import { createHash } from 'crypto';
import {
  renumberPictureTags,
  extractOpenH3IrText,
  extractOpenH3Dialogue,
  extractGroundedSpeech,
  extractOpenH3AssetNotes,
  extractOpenH3BriefMeta,
  extractOpenH3ShotCount,
  extractOpenH3CharacterPictures,
  extractOpenH3CharacterPictureRoles,
  enrichOpenH3DialogueSpeakers,
  rescueOpenH3RejectedWritten,
  mapOpenH3Role,
  resolveOpenH3AssetRole,
  findUnreferencedPictures,
  putOpenH3Asset,
  fetchImageAsset,
  postOpenH3Brief,
} from './openh3-client';

/** 构造 fetch Response 的轻量 stub */
function respStub(opts: { ok?: boolean; status?: number; body?: unknown; raw?: string }) {
  const text =
    opts.raw !== undefined ? opts.raw : JSON.stringify(opts.body ?? {});
  return {
    ok: opts.ok ?? (opts.status ?? 200) < 400,
    status: opts.status ?? 200,
    text: async () => text,
    json: async () => (text ? JSON.parse(text) : {}),
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  } as unknown as Response;
}

describe('findUnreferencedPictures(图片覆盖检查,2026-10-30 ready 剪枝实录)', () => {
  it('全覆盖:7 张附件全部在产物中被引用 → 空缺口', () => {
    const text = [
      '<Subject 1> is the man in <Picture 1>.',
      '<Subject 2> wears attire from <Picture 2>.',
      '<Picture 7> is the style reference.',
    ].join('\n');
    // 编号 1-7 都在文本里出现才算全覆盖,此处构造 1/2/7 之外再补齐
    const full = text + '\n<Picture 3> <Picture 4> <Picture 5> <Picture 6>';
    expect(findUnreferencedPictures(full, 7)).toEqual([]);
  });
  it('e80ce5f7 形态:产物只引用 <Picture 1>/<Picture 2>/<Picture 7> → 缺口 [3,4,5,6]', () => {
    const text = [
      'subject_definitions:',
      '<Subject 1> is the man in <Picture 1>.',
      '<Subject 2> is the person in <Picture 2>.',
      '<Picture 7> is the style and composition reference.',
      'detailed_description: <Subject 1> (S1) says <d>[Chinese] 台词</d>.',
    ].join('\n');
    expect(findUnreferencedPictures(text, 7)).toEqual([3, 4, 5, 6]);
  });
  it('单张缺口:只丢 1 张 → 返回该编号(调用方按阈值容忍)', () => {
    const text = '<Picture 1> <Picture 2> <Picture 4> <Picture 5>';
    expect(findUnreferencedPictures(text, 5)).toEqual([3]);
  });
  it('产物中的超范围编号不计入(<Picture 8> 在 7 张附件下忽略)', () => {
    const text = '<Picture 1> <Picture 2> <Picture 3> <Picture 4> <Picture 5> <Picture 6> <Picture 7> <Picture 8>';
    expect(findUnreferencedPictures(text, 7)).toEqual([]);
  });
});

describe('renumberPictureTags(openh3 参考图失败重编号)', () => {
  it('中间一张失败:后续标签前移补位', () => {
    const out = renumberPictureTags(
      'A <Picture 1> B <Picture 2> C <Picture 3>',
      [1], // 第2张失败(0起)
      3,
    );
    expect(out).toBe('A <Picture 1> B  C <Picture 2>');
  });

  it('首张失败:全部前移', () => {
    const out = renumberPictureTags('<Picture 1> X <Picture 2> Y <Picture 3>', [0], 3);
    expect(out).toBe(' X <Picture 1> Y <Picture 2>');
  });

  it('尾张失败:前缀编号不变', () => {
    const out = renumberPictureTags('<Picture 1> <Picture 2> <Picture 3>', [2], 3);
    expect(out).toBe('<Picture 1> <Picture 2> ');
  });

  it('超范围编号标签原样保留(防御:衍生尾帧后置拼接在 IR 之后)', () => {
    const out = renumberPictureTags('<Picture 1> <Picture 5>', [0], 1);
    expect(out).toBe(' <Picture 5>');
  });

  it('无失败:逐字节原样(空替换路径)', () => {
    const prompt = '<Picture 1> 文案 <Picture 2>';
    expect(renumberPictureTags(prompt, [], 2)).toBe(prompt);
  });
});

describe('extractOpenH3IrText(brief 响应三层解析)', () => {
  it('ir 为对象:取 ir.prompt(5090 实测形态)', () => {
    expect(
      extractOpenH3IrText({ plan: {}, ir: { prompt: 'subject_definitions: …' } }),
    ).toBe('subject_definitions: …');
  });

  it('ir 为字符串:直接取', () => {
    expect(extractOpenH3IrText({ ir: '  abc  ' })).toBe('abc');
  });

  it('ir 为对象且无 prompt:回退 ir.document', () => {
    expect(
      extractOpenH3IrText({ presentation: 'p', plan: {}, ir: { document: 'doc' } }),
    ).toBe('doc');
  });

  it('缺失 ir:抛错并带顶层键清单(排障可定位)', () => {
    expect(() => extractOpenH3IrText({ presentation: 'x', plan: {} })).toThrow(
      /顶层键: presentation,plan/,
    );
  });

  it('ir 为空串:视为缺失(不返回空提示词)', () => {
    expect(() => extractOpenH3IrText({ ir: '   ' })).toThrow(/未含 ir 文档/);
  });
});

describe('extractOpenH3Dialogue(<d> 台词锁定提取)', () => {
  it('中文标签提取并从 intent 剥离,语言映射为 Chinese', () => {
    const src =
      '她开口:<d>[中文] 这一局,我押全部。</d> 镜头推近。<d>[中文] 你敢跟吗?</d>';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toEqual([
      { text: '这一局,我押全部。', language: 'Chinese' },
      { text: '你敢跟吗?', language: 'Chinese' },
    ]);
    expect(out.intent).toBe('她开口: 镜头推近。');
    expect(out.skipped).toBe(0);
  });

  it('英文全名标签同样识别(官方 skill 口径)', () => {
    const out = extractOpenH3Dialogue('he says <d>[English] All in.</d> and leaves');
    expect(out.dialogue).toEqual([{ text: 'All in.', language: 'English' }]);
    expect(out.intent).toBe('he says  and leaves');
  });

  it('未知语言:不提取不剥离(skipped 计数,留在 intent)', () => {
    const src = '旁白:<d>[粤语] 洗唔洗手?</d> 结束';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toEqual([]);
    expect(out.intent).toBe(src);
    expect(out.skipped).toBe(0); // 未知语言整段保留,不算 skipped(仍完整留在 intent)
  });

  it('空台词段:剥离但不进 dialogue(计 skipped)', () => {
    const out = extractOpenH3Dialogue('前 <d>[中文]   </d> 后');
    expect(out.dialogue).toEqual([]);
    expect(out.skipped).toBe(1);
  });

  it('无 <d> 的提示词:逐字节原样', () => {
    const src = '普通的提示词,没有任何对白标记';
    expect(extractOpenH3Dialogue(src).intent).toBe(src);
  });

  it('台词内 <Picture N> 道具标记被剥离(2026-10-31 stable 台词夹道具图实录)', () => {
    const src =
      '李丽丽翻卡片惊呼:{下午三点，凯悦<Picture 10>婚礼酒店宴会厅……你们今天就办酒？!}' +
      '另一处 <d>[Chinese] 这，才是正菜。</d>';
    const out = extractOpenH3Dialogue(src);
    // dialogue.text 不含任何 Picture 标记(逐字校验按干净台词比对)
    for (const d of out.dialogue) {
      expect(d.text).not.toMatch(/<Picture\s+\d+>/);
    }
    expect(out.dialogue[0].text).toBe('下午三点，凯悦婚礼酒店宴会厅……你们今天就办酒？!');
    expect(out.dialogue[1].text).toBe('这，才是正菜。');
  });

  it('台词只剩 <Picture N>(无中文):剥离后不提取、不误伤', () => {
    const src = '无实义段:{<Picture 3>}';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toEqual([]);
  });

  it('花括号台词(前端生产格式)提取为 Chinese 并剥离', () => {
    const src = '荷一官报牌:{最后一张,红桃K。}(平稳职业音);苏一福喝道:{梭哈,敢跟吗?}';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toEqual([
      { text: '最后一张,红桃K。', language: 'Chinese' },
      { text: '梭哈,敢跟吗?', language: 'Chinese' },
    ]);
    expect(out.intent).toBe('荷一官报牌:(平稳职业音);苏一福喝道:');
  });

  it('英文/数字花括号段不误伤(非台词原样保留)', () => {
    const src = '参数 {ratio_16x9} 与 {2026} 不是台词';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toEqual([]);
    expect(out.intent).toBe(src);
  });

  it('语言切换片段:英文花括号台词提取为 English,中文保持 Chinese', () => {
    const src =
      '张军军称赞{你中文说得比我还标准！}；' +
      "艾米丽兴奋回答{Oh my God, five years! I can't believe it!}";
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toEqual([
      { text: '你中文说得比我还标准！', language: 'Chinese' },
      { text: "Oh my God, five years! I can't believe it!", language: 'English' },
    ]);
    expect(out.intent).toBe('张军军称赞；艾米丽兴奋回答');
  });

  it('英文台词按自然语言形态识别,单词感叹句通过,参数占位继续排除', () => {
    const src = '她喊{Stop!};占位 {ratio_16x9} {2026} {error.message} {hello} 保留';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toEqual([{ text: 'Stop!', language: 'English' }]);
    expect(out.intent).toBe('她喊;占位 {ratio_16x9} {2026} {error.message} {hello} 保留');
  });

  it('音效标记 <哗啦啦> 尖括号天然不参与花括号提取', () => {
    const src = '筹码滑过<哗啦啦>,他说 {跟。}';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toEqual([{ text: '跟。', language: 'Chinese' }]);
    expect(out.intent).toContain('<哗啦啦>');
    expect(out.intent).not.toContain('{跟。}');
  });

  it('<d> 与 {} 混合格式都提取', () => {
    const out = extractOpenH3Dialogue('他说 {你好。} 她 <d>[中文] 再见。</d> 结束');
    expect(out.dialogue).toEqual([
      { text: '你好。', language: 'Chinese' },
      { text: '再见。', language: 'Chinese' },
    ]);
  });

  it('多行台词空白统一归一(单换行/tab 也与 sidecar 一致)', () => {
    const out = extractOpenH3Dialogue('<d>[中文] 第一行\n\t第二行  第三行</d>');
    expect(out.dialogue[0].text).toBe('第一行 第二行 第三行');
  });

  it('已识别 <d> 区间内的 brace 不重复提取', () => {
    const out = extractOpenH3Dialogue('<d>[Chinese] {嵌套只算一次}</d>');
    expect(out.dialogue).toEqual([
      { text: '{嵌套只算一次}', language: 'Chinese' },
    ]);
  });

  it('语言标签允许空白并统一 canonical', () => {
    const out = extractOpenH3Dialogue('<d>[ Chinese ] 你好。</d>');
    expect(out.dialogue).toEqual([{ text: '你好。', language: 'Chinese' }]);
    expect(out.intent).toBe('');
  });

  it('未知语言内嵌 brace 仍整段原样保留,不改判中文', () => {
    const src = '<d>[粤语] {洗唔洗手?}</d>';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toEqual([]);
    expect(out.intent).toBe(src);
  });

  it('台词后缀画外音注记也携带权威元数据,普通 delivery 注记不误判', () => {
    const src =
      '【分镜4 | 3s】双手掀牌,{请开牌。}（画外音，短促，一字一顿）。' +
      '另一人只是压低声音,{坐下。}（音量提高）。';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue[0].voiceover?.source).toBe('narration');
    expect(out.dialogue[1].voiceover).toBeUndefined();
  });

  it('门外画外音与开放结尾携带权威音频元数据', () => {
    const src =
      '粗嗓门从门缝挤进来{林公子！王管事传话——期限改明日巳时！}' +
      '门外画外音接着砸进来{人不到，宅子契和账底一块儿送侯府！}' +
      '苏杰惊讶地低声说{曼曼？！你怎么——}';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toHaveLength(3);
    expect(out.dialogue[0].voiceover?.source).toBe('outside_door');
    expect(out.dialogue[1].voiceover?.source).toBe('outside_door');
    expect(out.dialogue[2].voiceover).toBeUndefined();
    expect(out.dialogue[2].openEnded).toBe(true);
  });

  it('可见角色拿手机/持话筒亲自说话不误标画外音', () => {
    const src =
      '【角色:周正】拿着手机，对林晚说{我在楼下}' +
      '【角色:司仪】站在台上，对着话筒说{婚礼开始}';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue.every((d) => !d.voiceover)).toBe(true);
  });

  it('对电话那头说/报是可见角色通话,不误标电话画外音', () => {
    const src =
      '罗大鹏握着手机对电话那头报上姓氏{姓罗。先准备，人马上到。}' +
      '罗大鹏继续对电话那头说{淋雨昏过去了，我十分钟到。}' +
      '罗大鹏对电话那头低声说{撑着点。}';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toHaveLength(3);
    expect(out.dialogue.every((d) => !d.voiceover)).toBe(true);
  });

  it('电话远端真实传来的声音仍标记 phone 画外音', () => {
    const out = extractOpenH3Dialogue(
      '电话那头传来{我马上到}听筒里传来{请先准备}电话里传出{收到}',
    );
    expect(out.dialogue.map((d) => d.voiceover?.source)).toEqual(['phone', 'phone', 'phone']);
  });

  it('台词内角色标注括号剥离:保留称呼,去掉图引用+声线描述(2026-11-01 stable 片段21)', () => {
    const src =
      '【角色:阿岩（<Picture 5>，<Picture 2>，热血莽直的少年男声）】躬下身，' +
      '{巫姑（<Picture 8>，<Picture 4>，苍老威严的老年女声，音色沙哑低沉，' +
      '语速缓慢一字一顿，语气多疑冷峻，带久居上位的压迫感，标准普通话，无明显口音），' +
      '那道光救了我，他们不是祸根。}';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toHaveLength(1);
    expect(out.dialogue[0].text).toBe('巫姑，那道光救了我，他们不是祸根。');
  });

  it('纯图引用括号同样剥离,保留角色名', () => {
    const out = extractOpenH3Dialogue('他说{巫姑（<Picture 1>，<Picture 2>）救了我}');
    expect(out.dialogue[0].text).toBe('巫姑救了我');
  });

  it('台词中间出现的标注括号也剥离', () => {
    const out = extractOpenH3Dialogue('他喊{住手！巫姑（，，苍老女声）是我师父}');
    expect(out.dialogue[0].text).toBe('住手！巫姑是我师父');
  });

  it('角色声线标注末尾带句号也剥离:图片+声线关键词强证据优先', () => {
    const src =
      '{艾米丽（<Picture 5>，<Picture 3>，明朗清亮的年轻女声，音高偏高，' +
      '中文部分语速偏慢、一字一顿，带明显美式口音，认真而可爱；' +
      '英语部分为加州美式英语，语速快、连珠炮式，情绪热情外放。），' +
      '有句话，我必须当面跟你说清楚。}';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toEqual([
      { text: '艾米丽，有句话，我必须当面跟你说清楚。', language: 'Chinese' },
    ]);
  });

  it('合法括号内容(带句读/动作描述/无关键词)一律保留', () => {
    const out = extractOpenH3Dialogue(
      '甲说{你（还愣着干什么？）倒是说话啊}' +
      '乙说{我叫（停顿）巫姑}' +
      '丙说{他说（好吧）}',
    );
    expect(out.dialogue[0].text).toBe('你（还愣着干什么？）倒是说话啊');
    expect(out.dialogue[1].text).toBe('我叫（停顿）巫姑');
    expect(out.dialogue[2].text).toBe('他说（好吧）');
  });
});

describe('extractGroundedSpeech(源文可溯口播索引,2026-11-13 片段13 回归)', () => {
  /**
   * 真实片段(54aa0bd1 / episode6 / scene 3a89bad3「片段13：我不是时候」)送进 skill 的
   * 原始提示词节选:分镜1 把两句台词写成散文且 shot.dialogue 留空,分镜2/3 用花括号。
   */
  const REAL_SEGMENT_13 = [
    '- 李莉莉（女）：22岁；专属面部五官长相全程锁定完美复刻 <Picture 4>，绝对不能改动。',
    '- 吴曼妮（女）：38岁；专属面部五官长相全程锁定完美复刻 <Picture 5>，绝对不能改动。',
    '- 场景：参考 <Picture 7>（罗大鹏家客厅），图片仅做风格参考。',
    '【分镜1 | 4s】中景，固定运镜，罗大鹏-正装照接过来笑了笑，说晚上饭局改八点，' +
      '吴曼妮-诱惑秘书装照「嗯」了一声，侧头看见李莉莉-出行便装照，点头算是招呼，保持面部特征稳定一致',
    '【分镜2 | 6s】中近景，语气客气地吴曼妮说{李小姐来了，那我先走了。}（音量适中，语调公事公办），' +
      '声音淡淡{我来的不是时候。}（尾音压得低），保持面部特征稳定一致',
    '【分镜3 | 5s】中近景，只低声罗大鹏说{莉莉，东西先放门口吧。}（音量平，像在安排一件小事），' +
      '李莉莉-出行便装照没回答，手指在保温袋提手上越攥越紧，保持面部特征稳定一致',
  ].join('\n');

  it('真实片段:引号「嗯」与 3 条花括号台词进入独立区域', () => {
    const { regions } = extractGroundedSpeech(REAL_SEGMENT_13);
    expect(regions).toEqual(
      expect.arrayContaining([
        '李小姐来了，那我先走了。',
        '我来的不是时候。',
        '莉莉，东西先放门口吧。',
        '嗯',
      ]),
    );
  });

  it('真实片段:散文口播「晚上饭局改八点」登记为源文小句的 alt 变体', () => {
    const { clauses } = extractGroundedSpeech(REAL_SEGMENT_13);
    const hit = clauses.find((c) => c.alt === '晚上饭局改八点');
    expect(hit).toBeTruthy();
    expect(hit!.text).toBe('说晚上饭局改八点');
  });

  it('「没回答」不产生口播 alt 变体(否则后半个动作句会被当成口播)', () => {
    const { clauses } = extractGroundedSpeech(REAL_SEGMENT_13);
    expect(clauses.some((c) => c.alt && c.alt.includes('攥越紧'))).toBe(false);
  });

  it('词形守卫已移除:宁可多抽无害 alt,也不误杀真实口播', () => {
    // 2026-11-14 复核:负向后顾会把真实口播一起拦掉
    // (「他回答今晚不行」「他答应明天去」被当成非口播 → 质量门继续误杀整片段)
    const { clauses } = extractGroundedSpeech(
      '小说写完了，味道很香，听说他会来。他回答得很干脆。她提问之后就走了。屋里传来一阵呼喊声。' +
        '他回答今晚不行。他答应明天去。',
    );
    const alts = clauses.filter((c) => c.alt).map((c) => c.alt);
    // 真实口播必须被抽出(修复前会被负向后顾拦掉)
    expect(alts).toEqual(expect.arrayContaining(['今晚不行', '明天去']));
    // 动词残片不得成为 alt(「他低声说道」→ alt 只剩一个「道」)
    expect(alts.every((a) => a.length >= 2)).toBe(true);
  });

  it('纯叙述/样板句/禁止项不带口播证据(不能被模型当成台词放行)', () => {
    const { clauses } = extractGroundedSpeech(
      '【分镜1 | 4s】中景，固定运镜，罗大鹏接过来笑了笑，说晚上饭局改八点，保持面部特征稳定一致，' +
        '禁止任何字幕、文字或其他国家语言字母。',
    );
    const spokenText = clauses.filter((c) => c.spoken).map((c) => c.text);
    // 只有含说话动词的小句才是口播
    expect(spokenText).toContain('说晚上饭局改八点');
    expect(spokenText).not.toContain('保持面部特征稳定一致');
    expect(spokenText).not.toContain('禁止任何字幕、文字或其他国家语言字母');
  });

  it('角色名带冒号的写法也能对上模型只写后半句的情况', () => {
    const { clauses } = extractGroundedSpeech('罗大鹏-正装照：晚上饭局改八点，保持面部特征稳定一致');
    expect(clauses.map((c) => c.text)).toEqual(
      expect.arrayContaining(['罗大鹏-正装照', '晚上饭局改八点']),
    );
  });
});

describe('mapOpenH3Role(角色词汇映射)', () => {
  it('三种内部角色映射到 h3ir 词汇表', () => {
    expect(mapOpenH3Role('first_frame')).toBe('frame_anchor_first');
    expect(mapOpenH3Role('last_frame')).toBe('frame_anchor_last');
    expect(mapOpenH3Role('reference_image')).toBe('subject');
  });

  it('未知角色回退 subject(h3ir 按 subject 参考推导 ref2va)', () => {
    expect(mapOpenH3Role('whatever')).toBe('subject');
  });
});

describe('extractOpenH3AssetNotes(绑定语句提取)', () => {
  const PROD_LIKE = [
    '【表演指令——角色必须活着】每个角色此刻都要有目标与阻碍,用行为和微表情去追逐。',
    '- 李艾艾(女):专属面部五官长相全程锁定完美复刻 <Picture 5>,绝对不能改动;',
    '穿衣穿搭造型、装束样式严格遵守 <Picture 1>;',
    '- 场景:参考 <Picture 7>(商场门口),图片仅做风格参考,实际场景要按剧情描述和需要进行调整',
    '【分镜1 | 3s】中景固定,李艾艾一手提着婴儿用品袋[图片1]、一手扶着腰从玻璃门里出来,一辆酒红色跑车[图片2]急刹在路边,她目光抬向跑车,眉心从放松到微微蹙起,长镜头持续推进剧情发展与表演细节变化全身镜头',
  ].join('\n');

  it('面部/服装/场景绑定句分别归到对应图的 note', () => {
    const notes = extractOpenH3AssetNotes(PROD_LIKE, 7);
    expect(notes[4]).toContain('面部五官长相全程锁定完美复刻 <Picture 5>');
    expect(notes[0]).toContain('穿衣穿搭造型、装束样式严格遵守 <Picture 1>');
    expect(notes[6]).toContain('图片仅做风格参考');
  });

  it('超长分镜句(>120字)不进 note,无绑定图片为 undefined', () => {
    const notes = extractOpenH3AssetNotes(PROD_LIKE, 7);
    expect(notes[1]).toBeUndefined(); // Picture 2 只在长分镜句里出现
    expect(notes[2]).toBeUndefined();
  });

  it('完全相同的绑定句多次出现只收一次(分镜中逐字重复引用)', () => {
    const notes = extractOpenH3AssetNotes(
      '面部锁定 <Picture 3>。第一分镜重复:面部锁定 <Picture 3>。\n第二分镜重复:面部锁定 <Picture 3>。',
      3,
    );
    // 后两次出现带了「第X分镜重复:」前缀,属不同句会被收录;断言核心句在内且总量受控(≤3 句)
    expect(notes[2]).toContain('面部锁定 <Picture 3>');
    expect(notes[2]!.split(' | ').length).toBeLessThanOrEqual(3);
    // 逐字相同的重复不再叠加
    const dup = extractOpenH3AssetNotes(
      '面部锁定 <Picture 3>。\n面部锁定 <Picture 3>。',
      3,
    );
    expect(dup[2]).toBe('面部锁定 <Picture 3>');
  });

  it('无任何引用时全 undefined', () => {
    expect(extractOpenH3AssetNotes('没有任何图片引用的提示词', 3)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  // 2026-10-28 生产回归:真实赌场片段的绑定句 129-146 字、全角分号——
  // 旧正则只有半角分号,整句超 120 上限被丢,6 张人物图全部裸传(角色分裂根因)
  const CASINO_PROD = [
    '- 荷一官(男):专属面部五官长相全程锁定完美复刻 <Picture 4>,绝对不能改动;穿衣穿搭造型、装束样式严格遵守 <Picture 1>;角色发型完全参考 <Picture 1>,全程保持一致不得改动;利落油滑的青年男声,中音,报骰时腔调均匀职业化,慌乱时破音发虚。',
    '- 林一宸(男):专属面部五官长相全程锁定完美复刻 <Picture 5>,绝对不能改动;穿衣穿搭造型、装束样式严格遵守 <Picture 2>;角色发型完全参考 <Picture 2>,全程保持一致不得改动;中低音男声,语速不疾不徐,带一点漫不经心的笑意,声线清亮有磁性,偶尔压低时透出冷意。',
    '- 苏一福(男):专属面部五官长相全程锁定完美复刻 <Picture 6>,绝对不能改动;穿衣穿搭造型、装束样式严格遵守 <Picture 3>;角色发型完全参考 <Picture 3>,全程保持一致不得改动;略尖利的中年男声,语速较快,语气讨好,带南方口音。',
    '- 场景:参考 <Picture 7>(现代澳门赌场),图片仅做风格参考,实际场景要按剧情描述和需要进行调整',
  ].join('\n');

  it('生产真实绑定句(129-146字+全角分号):6 张人物图 note 全部提取', () => {
    const notes = extractOpenH3AssetNotes(CASINO_PROD, 7);
    for (let i = 0; i < 6; i++) {
      expect(notes[i]).toBeDefined();
    }
    // 脸照与服装照绑成同一角色:荷一官=Picture 4(脸)+Picture 1(衣)。
    // 角色名随「面部」子句进脸照 note;服装照 note 是纯绑定子句——
    // 完整绑定行仍保留在 intent 原文里,analyzer 有全量语境
    expect(notes[3]).toContain('荷一官');
    expect(notes[3]).toContain('面部五官长相全程锁定完美复刻 <Picture 4>');
    expect(notes[0]).toContain('穿衣穿搭造型、装束样式严格遵守 <Picture 1>');
    expect(notes[0]).toContain('角色发型完全参考 <Picture 1>');
    expect(notes[4]).toContain('<Picture 5>');
    expect(notes[5]).toContain('<Picture 6>');
    // 场景图 note 带「仅做风格参考」语义(供 role 映射与 analyzer)
    expect(notes[6]).toContain('仅做风格参考');
  });

  it('角色定义行含 ≥2 图时生成跨图「同一人物」配对声明(round-01 角色分裂根治)', () => {
    const notes = extractOpenH3AssetNotes(CASINO_PROD, 7);
    // 荷一官 = Picture 4(脸) + Picture 1(衣/发):两图 note 互指
    expect(notes[3]).toContain('与 <Picture 1> 同属角色「荷一官」的同一人物');
    expect(notes[0]).toContain('与 <Picture 4> 同属角色「荷一官」的同一人物');
    // 林一宸 = Picture 5 + Picture 2;苏一福 = Picture 6 + Picture 3
    expect(notes[4]).toContain('与 <Picture 2> 同属角色「林一宸」的同一人物');
    expect(notes[1]).toContain('与 <Picture 5> 同属角色「林一宸」的同一人物');
    expect(notes[5]).toContain('与 <Picture 3> 同属角色「苏一福」的同一人物');
    expect(notes[2]).toContain('与 <Picture 6> 同属角色「苏一福」的同一人物');
    // 配对声明插在最前(note 以配对句开头)
    expect(notes[3]!.startsWith('与 <Picture 1>')).toBe(true);
    // 场景图无配对(不在角色定义行)
    expect(notes[6]).not.toContain('同一人物');
  });

  it('单图角色定义行不生成配对(无可配对对象)', () => {
    const notes = extractOpenH3AssetNotes(
      '- 独角(男):面部锁定 <Picture 1>,服装也看 <Picture 1>。',
      2,
    );
    expect(notes[0]).not.toContain('同一人物');
  });
});

describe('extractOpenH3ShotCount(分镜数提取)', () => {
  it('取【分镜N】最大 N', () => {
    expect(
      extractOpenH3ShotCount('【分镜1 | 4s】…【分镜2 | 4s】…【分镜4 | 3s】…【分镜3 | 4s】'),
    ).toBe(4);
  });

  it('无分镜标记返回 undefined(不传 shots)', () => {
    expect(extractOpenH3ShotCount('普通提示词没有分镜')).toBeUndefined();
  });

  it('超过 12 的异常值不传(防误识别)', () => {
    expect(extractOpenH3ShotCount('【分镜99】')).toBeUndefined();
  });
});

describe('resolveOpenH3AssetRole(note 语义 role 解析)', () => {
  it('note 含「风格参考」→ style(场景图不被拆成多个主体)', () => {
    expect(
      resolveOpenH3AssetRole(
        'reference_image',
        '场景:参考 <Picture 7>(现代澳门赌场),图片仅做风格参考',
      ),
    ).toBe('style');
  });

  it('note 含「场景」但无「风格参考」→ environment', () => {
    expect(
      resolveOpenH3AssetRole('reference_image', '场景:参考 <Picture 7>(澳门赌场)'),
    ).toBe('environment');
  });

  it('人物绑定句不受影响:仍 subject', () => {
    expect(
      resolveOpenH3AssetRole(
        'reference_image',
        '荷一官(男):专属面部五官长相全程锁定完美复刻 <Picture 4>',
      ),
    ).toBe('subject');
  });

  it('首尾帧锚点绝不被 note 改写', () => {
    expect(resolveOpenH3AssetRole('first_frame', '场景 风格参考')).toBe(
      'frame_anchor_first',
    );
    expect(resolveOpenH3AssetRole('last_frame', '场景')).toBe('frame_anchor_last');
  });

  it('无 note:基准映射原样', () => {
    expect(resolveOpenH3AssetRole('reference_image')).toBe('subject');
  });
});

describe('extractOpenH3BriefMeta(响应质量元数据)', () => {
  it('degraded 信封:status/source/fallback_reason/rejected_rules 全提取', () => {
    const meta = extractOpenH3BriefMeta({
      status: 'degraded',
      source: 'draft',
      fallback_reason: 'the written brief still failed after 2 correction pass(es): T6-time-past-end',
      ir: {
        prompt: 'subject_definitions: …',
        provenance: {
          rejected_rules: ['T6-time-past-end: shot exceeds', 'T12-x: y'],
          analyzer_model: '/root/models/qwen25-vl-32b-awq',
          prose_model: null,
          fix_rounds: 2,
        },
      },
    });
    expect(meta.status).toBe('degraded');
    expect(meta.source).toBe('draft');
    expect(meta.fallbackReason).toContain('T6-time-past-end');
    expect(meta.rejectedRules).toHaveLength(2);
    expect(meta.analyzerModel).toContain('32b');
    expect(meta.fixRounds).toBe(2);
  });

  it('ready 信封:无 fallback,模型名可读', () => {
    const meta = extractOpenH3BriefMeta({
      status: 'ready',
      source: 'written',
      fallback_reason: null,
      ir: { prompt: 'x', provenance: { analyzer_model: 'vl', prose_model: 'vl' } },
    });
    expect(meta.status).toBe('ready');
    expect(meta.fallbackReason).toBeUndefined();
    expect(meta.rejectedRules).toEqual([]);
    expect(meta.proseModel).toBe('vl');
  });

  it('异常形态(无 status/provenance):尽力而为不抛错', () => {
    const meta = extractOpenH3BriefMeta({ ir: { prompt: 'x' } });
    expect(meta.status).toBeUndefined();
    expect(meta.rejectedRules).toEqual([]);
  });
});

describe('extractOpenH3Dialogue(说话人归属 speaker)', () => {
  const CASINO_LINES = [
    '- 荷一官(男):专属面部五官长相全程锁定完美复刻 <Picture 4>;',
    '- 林一宸(男):专属面部五官长相全程锁定完美复刻 <Picture 5>;',
    '- 苏一福(男):专属面部五官长相全程锁定完美复刻 <Picture 6>;',
    '【分镜1 | 4s】【角色:荷一官】立于桌首,右手从牌靴抽出最后一张公共牌,牌落在桌心,{最后一张,红桃K。}(平稳职业音);桌左侧【角色:林一宸】端坐不动。',
    '【分镜2 | 4s】苏一福双臂从筹码堆两侧收拢,发力前推,整堆筹码滑过押注线,{梭哈,敢跟吗?}(音量提高)。',
    '【分镜3 | 4s】林一宸不急不缓,指尖夹起最上一摞筹码推入桌心,手掌平拍桌面定住,{跟,一分不少。}(音量平稳)。',
  ].join('\n');

  it('花括号台词按前文最近提及的角色归属(生产四分镜形态)', () => {
    const out = extractOpenH3Dialogue(CASINO_LINES);
    expect(out.dialogue).toEqual([
      { text: '最后一张,红桃K。', language: 'Chinese', speaker: '荷一官' },
      { text: '梭哈,敢跟吗?', language: 'Chinese', speaker: '苏一福' },
      { text: '跟,一分不少。', language: 'Chinese', speaker: '林一宸' },
    ]);
  });

  it('<d> 标签台词同样归属', () => {
    const out = extractOpenH3Dialogue(
      '【角色:林一宸】端起茶杯,<d>[中文] 这一局到此为止。</d>',
    );
    expect(out.dialogue).toEqual([
      { text: '这一局到此为止。', language: 'Chinese', speaker: '林一宸' },
    ]);
  });

  it('无角色名单/无提及:不带 speaker 字段(对象形态与旧版一致)', () => {
    const out = extractOpenH3Dialogue('她开口:<d>[中文] 你好。</d>');
    expect(out.dialogue).toEqual([{ text: '你好。', language: 'Chinese' }]);
    expect(out.dialogue[0]).not.toHaveProperty('speaker');
  });

  // ===== v4:及物动词宾语剔除(2026-10-30 e80ce5f7 生产实录提炼的通用规则)=====
  // 触发结构:「动宾结构(打量X)是最近候选,正确角色标记在 100 字熔断窗外」→
  // 宾语被当说话人。规则对任何片段的「动词+角色名」结构生效,用例仅锁定行为防回退。
  const SJF_LINES = [
    '- 苏福(男):专属面部五官长相全程锁定完美复刻 <Picture 1>;',
    '- 林宸(男):专属面部五官长相全程锁定完美复刻 <Picture 3>;',
    '【分镜1 | 3s】【角色:苏福】上前一步,鞋尖踢向【角色:林宸】的小腿,林宸没退,保持面部特征稳定一致',
    '【分镜2 | 7s】镜头2:中近景固定,【角色:苏福】保持一脚在前的姿势,小眼睛从斜着看转为上下打量林宸,嘴角斜斜扯开,{姑爷,赌场已经派人上门催债。}(语速又快又利)',
    '【分镜3 | 5s】镜头3:近景仰角推近,【角色:苏福】把话从牙缝里挤出来,{像你这种废物,死在外头才干净。}(声音压下去)',
  ].join('\n');

  it('v4:动宾宾语(打量X)不作候选,归属跳到前文【角色:标记(生产事故形态)', () => {
    const out = extractOpenH3Dialogue(SJF_LINES);
    expect(out.dialogue.map((d) => d.speaker)).toEqual(['苏福', '苏福']);
  });

  it('v4:动词+体标记/数量补语(瞥了一眼/迎上)同样剔除', () => {
    const out = extractOpenH3Dialogue(
      [
        '- 苏福(男):复刻 <Picture 1>;',
        '- 林宸(男):复刻 <Picture 3>;',
        '【分镜1 | 4s】【角色:苏福】侧身,瞥了一眼林宸,{开门。}',
        '【分镜2 | 4s】【角色:苏福】迎上林宸的目光,{坐下。}',
      ].join('\n'),
    );
    expect(out.dialogue.map((d) => d.speaker)).toEqual(['苏福', '苏福']);
  });

  it('v4:主语形态的动词谓语不误剔(宾语是「他」非角色名,仍归主语)', () => {
    const out = extractOpenH3Dialogue(
      [
        '- 苏福(男):复刻 <Picture 1>;',
        '- 林宸(男):复刻 <Picture 3>;',
        '【分镜1 | 4s】林宸瞪他,{这一局到此为止。}',
      ].join('\n'),
    );
    expect(out.dialogue[0].speaker).toBe('林宸');
  });
});

describe('putOpenH3Asset(资产上传)', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('首次上传发起网络请求,同哈希第二次去重跳过', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(respStub({ status: 200, body: { ok: true } }));
    const asset = { sha256: 'a'.repeat(64), buffer: new ArrayBuffer(3) };
    await expect(putOpenH3Asset('http://h3ir:8420', asset, 1000)).resolves.toBe(true);
    await expect(putOpenH3Asset('http://h3ir:8420/', asset, 1000)).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `http://h3ir:8420/v1/assets/${'a'.repeat(64)}`,
    );
    expect(fetchMock.mock.calls[0][1]?.method).toBe('PUT');
  });

  it('非 2xx:抛错带状态码与响应体摘要', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(respStub({ status: 413, raw: '{"error":"too large"}' }));
    const asset = { sha256: 'b'.repeat(64), buffer: new ArrayBuffer(3) };
    await expect(putOpenH3Asset('http://h3ir:8420', asset, 1000)).rejects.toThrow(
      /HTTP 413/,
    );
  });
});

describe('fetchImageAsset(参考图下载)', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('正常下载:返回字节与 sha256', async () => {
    const bytes = new TextEncoder().encode('fake-png-bytes');
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => bytes.buffer,
    } as unknown as Response);
    const asset = await fetchImageAsset('http://oss/ref.png', 1000);
    expect(asset.buffer.byteLength).toBe(bytes.length);
    // sha256 与内容一致(预计算参照 crypto 模块自身,防止手写期望值漂移)
    expect(asset.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  });

  it('HTTP 404:抛错带 URL 摘要', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(respStub({ status: 404, raw: 'not found' }));
    await expect(fetchImageAsset('http://oss/gone.png', 1000)).rejects.toThrow(
      /下载参考图失败 HTTP 404/,
    );
  });

  it('空内容:抛错(防 0 字节资产污染 sha 空间)', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Response);
    await expect(fetchImageAsset('http://oss/empty.png', 1000)).rejects.toThrow(
      /参考图内容为空/,
    );
  });
});

describe('postOpenH3Brief(编译提交)', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('正常响应:按 contract 字段组装请求(assets/kind/role/dialogue/aspect)', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(respStub({ status: 200, body: { ir: { prompt: 'ok' } } }));
    await postOpenH3Brief(
      'http://h3ir:8420',
      {
        intent: 'intent-x',
        seconds: 10,
        aspect: '16:9',
        assets: [
          { sha256: 'c'.repeat(64), kind: 'image', role: 'subject' },
          { sha256: 'd'.repeat(64), kind: 'image', role: 'frame_anchor_first' },
        ],
        dialogue: [{ text: '这一局,我押全部。', language: 'Chinese' }],
      },
      1000,
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://h3ir:8420/v1/briefs');
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.intent).toBe('intent-x');
    expect(body.seconds).toBe(10);
    expect(body.aspect).toBe('16:9');
    expect(body.assets).toEqual([
      { sha256: 'c'.repeat(64), kind: 'image', role: 'subject' },
      { sha256: 'd'.repeat(64), kind: 'image', role: 'frame_anchor_first' },
    ]);
    expect(body.dialogue).toEqual([
      { text: '这一局,我押全部。', language: 'Chinese' },
    ]);
  });

  it('无 dialogue / aspect 时字段缺省不发送', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(respStub({ status: 200, body: { ir: { prompt: 'ok' } } }));
    await postOpenH3Brief(
      'http://h3ir:8420',
      { intent: 'x', seconds: 5, assets: [] },
      1000,
    );
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body).toEqual({ intent: 'x', seconds: 5, assets: [] });
  });

  it('HTTP 500:抛「HTTP 5xx」前缀错误(与 isIrRetryable 的可重试判定兼容)', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(respStub({ status: 500, raw: '{"error":"boom"}' }));
    await expect(
      postOpenH3Brief('http://h3ir:8420', { intent: 'x', seconds: 10, assets: [] }, 1000),
    ).rejects.toThrow(/^HTTP 500/);
  });

  it('非 JSON 响应:抛「响应非 JSON」(网关误配 HTML 报错页的场景)', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(respStub({ status: 200, raw: '<html>502</html>' }));
    await expect(
      postOpenH3Brief('http://h3ir:8420', { intent: 'x', seconds: 10, assets: [] }, 1000),
    ).rejects.toThrow(/brief 响应非 JSON/);
  });
});

describe('rescueOpenH3RejectedWritten(degraded 被拒稿机械自愈)', () => {
  const DIALOGUE = [
    { text: '最后一张，红桃K。', language: 'Chinese' },
    { text: '梭哈，敢跟吗？', language: 'Chinese' },
    { text: '跟，一分不少。', language: 'Chinese' },
    { text: '开牌。', language: 'Chinese' },
  ];
  // 复刻 round-08 真实病理:寒暄前言 + ### 标题 + **"台词"** (Chinese) +
  // [video editing] <Video 1> 幻觉前缀 + 尾声废话
  const SICK = [
    'Here is the corrected version of your brief, addressing all findings:',
    '',
    '### **subject_definitions:**',
    '<Subject 1> is the dealer in <Picture 1>, with white dress shirt, black bow tie.',
    '',
    '### **summary:**',
    '[video editing] The target video is an edited version of <Video 1>. It depicts a tense poker game with <Subject 1>.',
    '',
    '### **retention_analysis:**',
    '<Subject 1> (appears in [Shot 1]): fully_preserved - the attire is retained.',
    '',
    '### **detailed_description:**',
    'The target video is in a bright casino style.',
    '[Shot 1] The dealer announces, **"最后一张，红桃K。"** (Chinese). The camera pushes in.',
    '[Shot 2] At 00:04.000, the player says, **"梭哈，敢跟吗？"** (Chinese).',
    '[Shot 3] At 00:08.000, he responds, **"跟，一分不少。"** (Chinese).',
    '[Shot 4] At 00:11.000, a voice says, "开牌。" (Chinese).',
    '',
    '### **overall_soundscape:**',
    'Room tone continues throughout the video.',
    '',
    '### **non_diegetic_music:**',
    'N/A',
    '',
    'The video concludes with a dramatic pause, leaving the audience in suspense.',
  ].join('\n');

  it('形态病理全修:前言/标题/台词包装/幻觉前缀/尾声', () => {
    const r = rescueOpenH3RejectedWritten(SICK, DIALOGUE);
    expect(r).toBeDefined();
    expect(r!.text.startsWith('subject_definitions:')).toBe(true);
    expect(r!.text).not.toContain('###');
    expect(r!.text).not.toContain('**');
    expect(r!.text).not.toContain('<Video');
    expect(r!.text).toContain('[reference generation]');
    expect(r!.text).not.toContain('[video editing]');
    // 4 句台词各以 <d>[Chinese] …</d> 逐字出现一次
    for (const d of DIALOGUE) {
      const n = r!.text.split(`<d>[Chinese] ${d.text}</d>`).length - 1;
      expect(n).toBe(1);
    }
    // 尾声被裁
    expect(r!.text).not.toContain('dramatic pause');
    expect(r!.fixes.length).toBeGreaterThanOrEqual(4);
  });

  it('锁定台词缺失(内容问题)→ 自愈失败', () => {
    const missing = SICK.replace('[Shot 4] At 00:11.000, a voice says, "开牌。" (Chinese).', '[Shot 4] At 00:11.000, silence.');
    expect(rescueOpenH3RejectedWritten(missing, DIALOGUE)).toBeUndefined();
  });

  it('<Video 引用清除不尽 → 自愈失败', () => {
    const stuck = SICK.replace('The camera pushes in.', 'The camera pushes in <Video 2 尾帧>');
    // 该句不含句号结尾的 <Video N> 句法,清除后仍残留 → 失败
    expect(rescueOpenH3RejectedWritten(stuck.replace('<Video 2 尾帧>', '<Video 2>'), DIALOGUE)).toBeUndefined();
  });

  it('无 subject_definitions 段落 → 自愈失败', () => {
    expect(rescueOpenH3RejectedWritten('完全无关的文本', DIALOGUE)).toBeUndefined();
  });

  it('台词已在 <d> 内不重复包装;重复 <d> 去重保留首个', () => {
    const dup = SICK.replace(
      '[Shot 3] At 00:08.000, he responds, **"跟，一分不少。"** (Chinese).',
      '[Shot 3] <d>[Chinese] 跟，一分不少。</d> and again "跟，一分不少。" (Chinese).',
    );
    const r = rescueOpenH3RejectedWritten(dup, DIALOGUE);
    expect(r).toBeDefined();
    const n = r!.text.split('<d>[Chinese] 跟，一分不少。</d>').length - 1;
    expect(n).toBe(1);
  });
});

describe('extractOpenH3CharacterPictures + enrichOpenH3DialogueSpeakers(台词锚图)', () => {
  const PROMPT = [
    '- 荷一官(男):面部锁定 <Picture 4>;服装 <Picture 1>;发型 <Picture 1>。',
    '- 林一宸(男):面部锁定 <Picture 5>;服装 <Picture 2>。',
    '- 场景:参考 <Picture 7>(澳门赌场),仅做风格参考',
  ].join('\n');

  it('角色名 → 图片编号列表(去重保序)', () => {
    const m = extractOpenH3CharacterPictures(PROMPT, 7);
    expect(m.get('荷一官')).toEqual([4, 1]);
    expect(m.get('林一宸')).toEqual([5, 2]);
    expect(m.has('场景')).toBe(false);
  });

  it('speaker 富化:名字带参考图锚点', () => {
    const m = extractOpenH3CharacterPictures(PROMPT, 7);
    const out = enrichOpenH3DialogueSpeakers(
      [{ text: '最后一张，红桃K。', language: 'Chinese', speaker: '荷一官' }],
      m,
    );
    expect(out[0].speaker).toBe('荷一官(参考图 <Picture 4>、<Picture 1>)');
  });

  it('无 speaker 或名册外角色:原样不动', () => {
    const m = extractOpenH3CharacterPictures(PROMPT, 7);
    const out = enrichOpenH3DialogueSpeakers(
      [
        { text: '旁白。', language: 'Chinese' },
        { text: '台词。', language: 'Chinese', speaker: '路人甲' },
      ],
      m,
    );
    expect(out[0].speaker).toBeUndefined();
    expect(out[1].speaker).toBe('路人甲');
  });
});

describe('extractOpenH3CharacterPictureRoles(角色→参考图分工解析)', () => {
  // 生产源提示词形态:一行一个角色,面部图与服装图用分号隔开,发型图与服装图同号
  const SOURCE = [
    '- 荷一官（男）：专属面部五官长相全程锁定完美复刻 <Picture 4>，绝对不能改动；穿衣穿搭造型、装束样式严格遵守 <Picture 1>；角色发型完全参考 <Picture 1>，全程保持一致不得改动；利落油滑的青年男声，中音。',
    '- 林一宸（男）：专属面部五官长相全程锁定完美复树 <Picture 5>，绝对不能改动；穿衣穿搭造型、装束样式严格遵守 <Picture 2>；角色发型完全参考 <Picture 2>，全程保持一致不得改动；中低音男声。',
    '- 苏一福（男）：专属面部五官长相全程锁定完美复树 <Picture 6>，绝对不能改动；穿衣穿搭造型、装束样式严格遵守 <Picture 3>；角色发型完全参考 <Picture 3>，全程保持一致不得改动；略尖利的中年男声。',
    '- 场景：参考 <Picture 7>（现代澳门赌场），图片仅做风格参考，实际场景要按剧情描述和需要进行调整',
  ].join('\n');

  it('按角色分出面部桶与服装桶(场景行不进角色表)', () => {
    const roles = extractOpenH3CharacterPictureRoles(SOURCE, 7);
    expect(roles.map((r) => r.name)).toEqual(['荷一官', '林一宸', '苏一福']);
    const [he, lin, su] = roles;
    expect(he.faces).toEqual([4]);
    expect(he.outfits).toEqual([1]);
    expect(he.pictures).toEqual([1, 4]);
    expect(lin.faces).toEqual([5]);
    expect(lin.outfits).toEqual([2]);
    expect(su.faces).toEqual([6]);
    expect(su.outfits).toEqual([3]);
    // 场景行无 (男/女) 标记 → 不属任何角色
    expect(roles.some((r) => r.pictures.includes(7))).toBe(false);
  });

  it('逗号分隔的「面部 <Picture 4>,服装 <Picture 1>」也各自判准', () => {
    const roles = extractOpenH3CharacterPictureRoles(
      '- 张三（男）：面部 <Picture 2>，服装 <Picture 1>。',
      2,
    );
    expect(roles[0].faces).toEqual([2]);
    expect(roles[0].outfits).toEqual([1]);
  });

  it('超出参考图数量的编号不计入(与提交侧附件数一致)', () => {
    const roles = extractOpenH3CharacterPictureRoles(
      '- 张三（男）：面部 <Picture 4>，服装 <Picture 1>。',
      2,
    );
    expect(roles[0].pictures).toEqual([1]);
    expect(roles[0].faces).toEqual([]);
  });

  it('无角色行 → 空数组(上层据此不注入绑定块)', () => {
    expect(
      extractOpenH3CharacterPictureRoles('- 场景：参考 <Picture 1>。', 1),
    ).toEqual([]);
  });

  it('设定图形态(2026-11-27):同一张图的四个引用点(面部/表情/穿着/发型)→ 同图入 faces+outfits 两桶', () => {
    // 前置提示词设定图行的逐字形态（subjectManifest.renderSubjectPrefix 的 sheet 分支产物，
    // 编号换算成 H3 的 <Picture N> 形态）。区域短句必须保持现状——
    // 面部特征词在首处引用之前,穿着/发型特征词在后续引用之前,表情引用靠后向窗口归入 outfits。
    const SHEET_LINE =
      '- 林小满（女）：24岁；专属面部五官长相全程锁定完美复刻 <Picture 2>（取该图左侧上方的大头像），绝对不能改动；' +
      '角色表情参考 <Picture 2>左侧下方四宫格中与剧情情绪对应的一格；' +
      '穿衣穿搭造型、装束样式严格遵守 <Picture 2>右侧三个全身视图；' +
      '角色发型完全参考 <Picture 2>，全程保持一致不得改动；发音音色必须严格参考 [音频1]。';
    const roles = extractOpenH3CharacterPictureRoles(SHEET_LINE, 2);
    expect(roles.map((r) => r.name)).toEqual(['林小满']);
    expect(roles[0].faces).toEqual([2]);
    expect(roles[0].outfits).toEqual([2]);
    expect(roles[0].pictures).toEqual([2]);
  });
});

describe('extractOpenH3Dialogue(槽位标记 slotMarkers)', () => {
  it('剥离后在原位留 [DIALOGUE-N] 锚点,序号=台词出现顺序', () => {
    const out = extractOpenH3Dialogue(
      '荷官报牌:{最后一张,红桃K。}(职业音);苏一福喝道:{梭哈,敢跟吗?}',
      { slotMarkers: true },
    );
    expect(out.intent).toBe('荷官报牌:[DIALOGUE-1](职业音);苏一福喝道:[DIALOGUE-2]');
    expect(out.dialogue).toEqual([
      { text: '最后一张,红桃K。', language: 'Chinese' },
      { text: '梭哈,敢跟吗?', language: 'Chinese' },
    ]);
  });

  it('默认关闭:行为与旧版一致(纯剥离)', () => {
    const out = extractOpenH3Dialogue('他说 {你好。} 走了');
    expect(out.intent).toBe('他说  走了');
  });
});

describe('extractOpenH3AssetNotes(面部图防污染后缀)', () => {
  it('含面部/五官绑定句的图,配对声明带「仅面部参考」', () => {
    const notes = extractOpenH3AssetNotes(
      [
        '- 荷一官(男):专属面部五官长相全程锁定完美复刻 <Picture 4>,绝对不能改动;穿衣穿搭造型、装束样式严格遵守 <Picture 1>。',
      ].join('\n'),
      7,
    );
    expect(notes[3]).toContain('仅作面部参考,服装/造型/配饰勿参考此图');
    // 服装图不带防污染后缀
    expect(notes[0]).toContain('同一人物');
    expect(notes[0]).not.toContain('仅作面部参考');
  });
});

describe('extractOpenH3Dialogue(说话人归属 v2:介词剔除+分镜裁窗+冲突熔断)', () => {
  // 古装窄巷生产形态(bench-alley 实测):介词宾语与注解式提及的干扰
  const ALLEY = [
    '- 苏振海(男):面部锁定 <Picture 12>;服装 <Picture 6>。',
    '- 苏清鸢(女):面部锁定 <Picture 10>;服装 <Picture 5>。',
    '- 打手(男):面部锁定 <Picture 8>;服装 <Picture 3>。',
    '【分镜1 | 5s】中景固定,【角色:赵天豪(<Picture 7>,<Picture 2>,中年男声,嗓音油滑,语速平缓,带着玩味与压迫感,笑里藏刀。)】扇了扇手里的文书,朝打手(<Picture 8>,<Picture 3>,粗哑男声,嗓门大,语气蛮横,语速快而短促。)一抬下巴;打手抽出麻绳去捆林宸手腕。',
    '【分镜2 | 5s】中近景固定,【角色:苏振海(<Picture 12>,<Picture 6>,中年男声,语速急促慌乱,声音发虚,带着讨好与懦弱,情绪激动时音调拔高。)】(52岁,穿衣穿搭造型、装束样式严格遵守 <Picture 6>,角色发型完全参考 <Picture 6>,全程保持一致不得改动)从打手(<Picture 8>,<Picture 3>,粗哑男声,嗓门大,语气蛮横,语速快而短促。)后探出半个身子,{清鸢,回家吧。别让爹下不来台。}(声音发颤,带着半是恳求半是命令的滋味);苏清鸢(<Picture 10>,<Picture 5>,清亮温和的年轻女声,语速较快但清晰,情感压抑时带着决绝,尾音微微发颤。)侧过头,眼睛不看他,{你的台子早塌了。}(语速慢,尾音冷而平,每个字都像在敲钉子)。',
  ].join('\n');

  it('介词宾语不作候选:「从打手后探出」的爹台词归苏振海(宾语剔除后无冲突)', () => {
    const out = extractOpenH3Dialogue(ALLEY);
    // 第一句:打手是「从…后」宾语被剔除,候选只剩苏振海 → 正确归属
    expect(out.dialogue[0].speaker).toBe('苏振海');
    // 第二句:苏清鸢是当前分镜台词前唯一候选 → 归属她
    expect(out.dialogue[1].speaker).toBe('苏清鸢');
  });

  it('跨分镜的角色名不参与冲突(裁窗到当前分镜)', () => {
    const src = [
      '- 甲一(男):面部 <Picture 1>。',
      '- 乙二(男):面部 <Picture 2>。',
      '【分镜1 | 4s】甲一站定不动。',
      '【分镜2 | 4s】乙二上前一步,{你走。}(冷淡)。',
    ].join('\n');
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue[0].speaker).toBe('乙二');
  });

  it('同分镜近距离双角色 → 熔断不归属(开牌场景)', () => {
    const src = [
      '- 苏一福(男):面部 <Picture 6>。',
      '- 林一宸(男):面部 <Picture 5>。',
      '【分镜4 | 3s】特写,苏一福的手指先压住牌面,林一宸的手指始终稳定,掀牌动作干净匀速,{开牌。}(短促)。',
    ].join('\n');
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue[0].speaker).toBeUndefined();
  });

  it('单角色无冲突时正常归属(回归)', () => {
    const out = extractOpenH3Dialogue('【角色:林一宸】端起茶杯,{这一局到此为止。}');
    expect(out.dialogue[0]).toEqual({
      text: '这一局到此为止。',
      language: 'Chinese',
      speaker: '林一宸',
    });
  });
});

describe('extractOpenH3Dialogue(说话人归属 v3:对面宾语+形象照注解)', () => {
  it('「盯住对面【角色:X】,说{…}」——对面宾语剔除,归句子主语(2026-10-30 黑石赌场实测)', () => {
    const src = [
      '【分镜1 | 9s】中景固定,【场景:黑石赌场入口】,【角色:荷官】(30岁,【形象照:荷官(利落油滑的青年男声,中音)-赌场当值照】)按在桌沿的手慢慢松开,他抬起眼皮盯住对面【角色:林宸】(28岁,【形象照:林宸(低沉稳重的青年男声)-旧袍照】),说{赌场的规矩,押手先验资。}(音量不高)。',
      '【分镜2 | 3s】近景固定,林宸抬手把两枚旧筹码[图片2]拍上桌,说{就这个。}(尾音干脆)。',
    ].join('\n');
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue[0].speaker).toBe('荷官');
    expect(out.dialogue[1].speaker).toBe('林宸');
  });

  it('【形象照:X(…)】注解里的名字不作候选', () => {
    const src = '【分镜1 | 4s】【角色:荷官】(30岁,【形象照:林宸(某种声线)-某照】)独自坐着,说{开场了。}';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue[0].speaker).toBe('荷官');
  });
});
