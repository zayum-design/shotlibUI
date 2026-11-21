/**
 * 片段生成 · 分批切分 纯函数验证脚本(2026-11-15)
 *
 * 覆盖 app/creator/src/modules/create/drama/workflow/utils/episodeBatching.ts:
 *   - parseScriptBeats:按 `【片段节拍N】` 切分,每个节拍带上所属场头部(场景形象照不能丢)
 *   - splitScriptByBeats:每批文本 = 该批涉及的场头部(去重、按出现顺序) + 各节拍正文
 *   - pickBeatsPerBatch:按输出预算定批大小;无预算时用默认值
 *   - mergeBatchEpisodes:多批合并并把 index 重排为 0..N-1
 *
 * 用法(仓库根目录,node 22+ 原生 TS 类型擦除运行;前端包是 ESM("type":"module"),
 *       故 import 必须带 .ts 扩展名):
 *   node --experimental-strip-types --experimental-detect-module --no-warnings \
 *     tests/episode-batching/check-episode-batching.ts
 */
import {
  mergeBatchEpisodes,
  parseScriptBeats,
  pickBeatsPerBatch,
  splitScriptByBeats,
  stripPortraitDescriptions,
} from '../../app/creator/src/modules/create/drama/workflow/utils/episodeBatching.ts';

let pass = 0;
let fail = 0;

function eq(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}\n      实际: ${a}\n      期望: ${e}`);
  }
}

function ok(name: string, cond: boolean, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

// 与真实剧本同构：幕 → 场(时间 + 场景形象照) → 若干节拍
// ⚠️ 场 1 必须有 **3 个节拍**（2026-11-17 事故的触发形态）：
//    早前的实现把「场头部」切到**当前**节拍起点 ⇒ 同场第 2、3 拍的场头部里
//    夹带了前面几拍的正文 ⇒ 同一拍在批文本里被重复注入 ⇒ 模型把同一拍演了多遍
//    ⇒ 成片剧情重复（实测第 18 集 20 拍 → 73 个片段）
const SCRIPT = `# 故事梗概
（略）

# 剧本正文
## 第一幕：承接与升级
### 场 1：城市内湖附近酒店房间
- 深夜
- 场景形象照：
  - 苏杰：「苏杰 - 晚间男装照」——深灰色羊毛西装三件套
  - 李艾艾：「李艾艾 - 夜间居家照」——浅灰色棉质家居服
【片段节拍 1】门把手转动半圈，发出"咔哒"声。
苏杰：「都结束了。」
【片段节拍 2】苏杰推门而入，目光扫过手机屏幕。
罗大鹏：「既然来了，就听听你做了什么。」
苏杰（伸手）：「手机给我。」
【片段节拍 5】李艾艾在床边睁眼，盯着天花板。
李艾艾：「他走了？」

### 场 2：走廊
- 深夜
- 场景形象照：
  - 冯曼曼：「冯曼曼 - 居家便装照」——黑色丝质长裙
【片段节拍 3】冯曼曼靠在墙边，手里攥着一枚戒指。
冯曼曼：「你倒是回来了。」
【片段节拍 4】苏杰没接话，径直往里走。
苏杰：「让开。」
`;

console.log('\n[1] parseScriptBeats');
const beats = parseScriptBeats(SCRIPT);
eq('切出 5 个节拍', beats.length, 5);
eq('节拍序号', beats.map((b) => b.no), [1, 2, 5, 3, 4]);
ok(
  '节拍1 带上了场 1 的场景形象照',
  beats[0].sceneHeader.includes('苏杰 - 晚间男装照'),
  beats[0].sceneHeader,
);
ok('节拍3 带上了场 2 的场景形象照', beats[3].sceneHeader.includes('冯曼曼 - 居家便装照'), beats[3].sceneHeader);
ok('节拍正文含台词', beats[1].body.includes('手机给我'), beats[1].body);
ok('节拍正文不含下一节拍', !beats[1].body.includes('【片段节拍 3】'), beats[1].body);

console.log('\n[1b] 防夹带（2026-11-17 事故根因）');
// 场头部不得夹带别的拍的正文（含【片段节拍N】标记）
const headerLeak = beats.filter((b) =>
  [...b.sceneHeader.matchAll(/【片段节拍\s*(\d+)\s*】/g)].some((m) => m[1] !== String(b.no)),
);
eq('每拍的场头部都不含其它拍的标记', headerLeak.length, 0);
// 同场各拍的场头部文本必须完全一致（⇒ 切批去重才生效）
ok(
  '同场（拍1/2/5）的场头部文本完全一致',
  beats[0].sceneHeader === beats[1].sceneHeader && beats[1].sceneHeader === beats[2].sceneHeader,
  [beats[0].sceneHeader, beats[1].sceneHeader, beats[2].sceneHeader].join('\n---\n'),
);
// 正文不得跨到下一场（下一场标题块 + 其形象照服装描述）
const bodyCross = beats.filter((b) => /###\s*场/.test(b.body));
eq('每拍正文都不含下一场标题块', bodyCross.length, 0);
ok(
  '场 1 最后一拍（拍5）的正文不含场 2 的服装描述',
  !beats[2].body.includes('黑色丝质长裙'),
  beats[2].body,
);

console.log('\n[2] splitScriptByBeats');
const batches = splitScriptByBeats(SCRIPT, 2);
eq('切成 3 批（每批 2 拍）', batches.length, 3);
eq('第 1 批覆盖节拍 1-2', [batches[0].from, batches[0].to], [1, 2]);
eq('第 2 批覆盖节拍 5-3', [batches[1].from, batches[1].to], [5, 3]);
eq('第 3 批覆盖节拍 4', [batches[2].from, batches[2].to], [4, 4]);
ok('第 1 批含场 1 的场景形象照', batches[0].text.includes('苏杰 - 晚间男装照'));
ok('第 1 批含节拍 1、2 的台词', batches[0].text.includes('都结束了') && batches[0].text.includes('手机给我'));
ok('第 1 批不含节拍 3 的台词', !batches[0].text.includes('你倒是回来了'));
ok('第 3 批含场 2 的场景形象照', batches[2].text.includes('冯曼曼 - 居家便装照'));
ok('第 3 批含节拍 4 的台词', batches[2].text.includes('让开'));

// ★ 核心防复发断言：每批内每个【片段节拍N】只出现 1 次
//   （早前实现下，同场 3 拍时拍1 会出现 3 次 ⇒ 模型把同一拍演 3 遍 ⇒ 成片剧情重复）
const BEAT_MARK = /【片段节拍\s*(\d+)\s*】/g;
const countBeats = (t: string) => {
  const c: Record<string, number> = {};
  for (const m of t.matchAll(BEAT_MARK)) c[m[1]] = (c[m[1]] || 0) + 1;
  return c;
};
for (const b of splitScriptByBeats(SCRIPT, 3)) {
  const c = countBeats(b.text);
  const dup = Object.entries(c).filter(([, v]) => v > 1);
  eq(`批 ${b.from}-${b.to} 内每个节拍标记只出现 1 次`, dup.length, 0);
}
// 总标记数必须 == 拍数（不多不少 ⇒ 没有重复注入）
const totalMarks = splitScriptByBeats(SCRIPT, 3)
  .reduce((a, b) => a + [...b.text.matchAll(BEAT_MARK)].length, 0);
eq('所有批的节拍标记总数 == 剧本拍数（无重复注入）', totalMarks, 5);
const batches1 = splitScriptByBeats(SCRIPT, 1);
eq('每批 1 拍 ⇒ 5 批', batches1.length, 5);
ok('每批都带上了自己那一场的形象照', batches1.every((b) => b.text.includes('场景形象照')));
// 同场 3 拍落在同一批时，拍1 仍只出现 1 次（事故的触发形态）
const b3 = splitScriptByBeats(SCRIPT, 3)[0];
eq('同场 3 拍同批时，拍1 只出现 1 次', countBeats(b3.text)['1'], 1);
eq('同场 3 拍同批时，拍2 只出现 1 次', countBeats(b3.text)['2'], 1);
eq('同场 3 拍同批时，拍5 只出现 1 次', countBeats(b3.text)['5'], 1);
eq('同场 3 拍同批时，场 1 头部只出现 1 次', (b3.text.match(/###\s*场\s*1/g) || []).length, 1);

console.log('\n[3] 场头部去掉形象照描述（防诱导模型写服装）');
ok(
  '批次文本不含形象照描述',
  !splitScriptByBeats(SCRIPT, 2)[0].text.includes('深灰色羊毛西装三件套'),
  splitScriptByBeats(SCRIPT, 2)[0].text,
);
ok(
  '批次文本仍含形象照名（片段层要靠它引用参考图）',
  splitScriptByBeats(SCRIPT, 2)[0].text.includes('苏杰 - 晚间男装照'),
);

console.log('\n[4] pickBeatsPerBatch');
eq('无预算 ⇒ 默认 3 拍', pickBeatsPerBatch(), 3);
eq('32k 模型 ⇒ 2 拍', pickBeatsPerBatch(32768), 2);
eq('131k 模型 ⇒ 6 拍', pickBeatsPerBatch(131072), 6);
eq('384k 模型 ⇒ 6 拍（封顶）', pickBeatsPerBatch(384000), 6);

console.log('\n[4] mergeBatchEpisodes');
const merged = mergeBatchEpisodes([
  [{ id: 'a', title: '片段1：巷口堵路' }, { id: 'b', title: '片段2：雪夜闭门羹' }],
  [{ id: 'c', title: '片段1：一通没接完的电话' }],
]);
eq('合并 3 个片段', merged.length, 3);
eq('index 重排为 0..N-1', merged.map((e) => e.index), [0, 1, 2]);
eq('内容保持批内顺序', merged.map((e) => e.id), ['a', 'b', 'c']);
eq(
  'title 序号按合并后重写（否则每批都从"片段1"开始 ⇒ 重复错乱）',
  merged.map((e) => e.title),
  ['片段1：巷口堵路', '片段2：雪夜闭门羹', '片段3：一通没接完的电话'],
);
eq('空输入 ⇒ 空数组', mergeBatchEpisodes([]), []);
eq('无 title 的片段不报错', mergeBatchEpisodes([[{ id: 'x' }]])[0].title, undefined);

console.log('\n[4.5] 批次边界 isDerivative（2026-11-21 复审 M1）');
{
  // 后端按**单次响应内**的下标算衍生标记（index > 0）⇒ 每批第 0 个被判非衍生
  // ⇒ 批次边界的「上一片段尾帧 → 本片段首帧」变成硬切而非续接转场
  const m = mergeBatchEpisodes([
    [{ id: 'a' }, { id: 'b', continuesFromPrevious: true }],
    [{ id: 'c', continuesFromPrevious: true }],
  ]);
  eq('批次边界首片若声明 continuesFromPrevious ⇒ 修正为 isDerivative', m[2].isDerivative, true);
  eq('批内第 2 片不受影响（后端已按单响应下标判定）', m[1].isDerivative, undefined);
  const m2 = mergeBatchEpisodes([
    [{ id: 'a' }],
    [{ id: 'b' }], // 未声明 continuesFromPrevious ⇒ 不改
  ]);
  eq('未声明续接的批次边界片保持原样', m2[1].isDerivative, undefined);
}

console.log('\n[4.6] 剥形象照不截断对白行（2026-11-21 复审 #12）');
{
  const header = '### 第一场 御花园水榭旁 日\n苏青棠：「东施-乡村劳作照」——深灰色羊毛西装三件套';
  const stripped = stripPortraitDescriptions(header);
  eq('形象照描述被剥掉', stripped.includes('深灰色羊毛西装三件套'), false);
  eq('形象照名保留', stripped.includes('东施-乡村劳作照'), true);
  // 节拍正文**不再**剥（剥了会截断对白与动作）
  const script = '【片段节拍1】张三推门进来，低声说——你终于回来了。他把包扔在沙发上。';
  const batch = splitScriptByBeats(script, 3);
  eq('节拍正文保留破折号后的对白与动作', batch[0].text.includes('你终于回来了。他把包扔在沙发上'), true);
}

console.log('\n[5] 边界');
eq('无节拍标记的剧本 ⇒ 原样单批', splitScriptByBeats('随便一段文字', 3).length, 1);
eq('无节拍标记时文本原样', splitScriptByBeats('随便一段文字', 3)[0].text, '随便一段文字');
eq('空脚本 ⇒ 单批空文本', splitScriptByBeats('', 3)[0].text, '');
eq('批大小为 0 ⇒ 兜底到最小批（2 拍）', splitScriptByBeats(SCRIPT, 0).length, 3);

console.log(`\n结果: ${pass} 通过 / ${fail} 失败\n`);
if (fail > 0) process.exit(1);
