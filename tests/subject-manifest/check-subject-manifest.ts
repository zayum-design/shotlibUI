/**
 * 主体清单 / 前置提示词 纯函数验证脚本(2026-11-11)
 *
 * 覆盖 Step3 升级新增的公共纯函数层(utils/subjectManifest.ts)的关键口径:
 *   - stripSubjectDetails:只剥身份信息(年龄/形象照),不误伤表演提示与画面描述
 *   - renderSubjectPrefix:行首格式必须满足后端 OPENH3_CHARACTER_LINE_RE,
 *     且面部/装束语义关键词紧邻各自的 [图N](后端按 ±60 字窗口判别脸/装束)
 *   - prefixTextToTemplate / prefixTemplateToText:占位符往返、裸编号剔除、失效键降级
 *   - 护栏 A/B/C:孤儿图检测、结构自愈、花括号净化
 *
 * 用法(仓库根目录,node 22+ 原生 TS 类型擦除运行;前端包是 ESM("type":"module"),
 *       故 import 必须带 .ts 扩展名):
 *   node --experimental-strip-types --experimental-detect-module --no-warnings \
 *     tests/subject-manifest/check-subject-manifest.ts
 */
import {
  buildPrefixNumberMap,
  buildSubjectManifest,
  collectUnreferencedBindings,
  prefixTemplateToText,
  prefixTextToTemplate,
  renderSubjectPrefix,
  repairSubjectPrefix,
  sanitizePrefixText,
  stripSubjectDetails,
  type RawRefBinding,
  type SubjectEntry,
} from '../../app/creator/src/modules/create/drama/workflow/utils/subjectManifest.ts';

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
    console.log(`  ✗ ${name}\n      期望: ${e}\n      实际: ${a}`);
  }
}
function ok(name: string, cond: boolean, extra?: string) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${extra ? `\n      ${extra}` : ''}`);
  }
}

console.log('\n=== 1. stripSubjectDetails(外科式剥离) ===');
eq(
  '裸标签形态:年龄+形象照全剥',
  stripSubjectDetails(
    '@<role character-id="c1">李艾艾</role>（28岁，@<portrait character-id="c1" portrait-index="0">夜间睡衣照</portrait>）',
  ),
  '@<role character-id="c1">李艾艾</role>',
);
eq(
  '方括号包裹形态',
  stripSubjectDetails(
    '【角色:@<role character-id="c1">李艾艾</role>】（年龄未知，【形象照:夜间睡衣照】）',
  ),
  '【角色:@<role character-id="c1">李艾艾</role>】',
);
eq(
  '表演提示保留(不误伤)',
  stripSubjectDetails('@<role character-id="c1">李艾艾</role>（愤怒地质问）'),
  '@<role character-id="c1">李艾艾</role>（愤怒地质问）',
);
eq(
  '纯文本年龄不动(不误伤画面描述)',
  stripSubjectDetails('一个3岁的小孩在跑'),
  '一个3岁的小孩在跑',
);
eq(
  '角色名 6 字 + 年龄仍能剥',
  stripSubjectDetails(
    '@<role character-id="c1">欧阳娜娜娜娜</role>（28岁，@<portrait character-id="c1" portrait-index="0">照</portrait>）',
  ),
  '@<role character-id="c1">欧阳娜娜娜娜</role>',
);

console.log('\n=== 2. renderSubjectPrefix(行格式 = 后端契约) ===');
const bindings: RawRefBinding[] = [
  { key: 'char:c1:face', displayUrl: 'f.jpg', submitUrl: 'f.jpg', kind: 'image', role: 'face', ownerId: 'c1', ownerKind: 'char', subjectKey: 'char:c1', num: 4 },
  { key: 'char:c1:portrait', displayUrl: 'p.jpg', submitUrl: 'p.jpg', kind: 'image', role: 'portrait', ownerId: 'c1', ownerKind: 'char', subjectKey: 'char:c1', num: 1 },
  { key: 'scene:s5:img', displayUrl: 's.jpg', submitUrl: 's.jpg', kind: 'image', role: 'scene', ownerId: 's5', ownerKind: 'scene', subjectKey: 'scene:s5', num: 5 },
  { key: 'prop:p2:img', displayUrl: 'pr.jpg', submitUrl: 'pr.jpg', kind: 'image', role: 'prop', ownerId: 'p2', ownerKind: 'prop', subjectKey: 'prop:p2', num: 9 },
];
const subjects: SubjectEntry[] = [
  { key: 'char:c1', kind: 'char', id: 'c1', name: '李艾艾', gender: '女', age: '28岁', refs: bindings.filter((b) => b.subjectKey === 'char:c1') },
  { key: 'scene:s5', kind: 'scene', id: 's5', name: '滨江酒店宴会厅', refs: bindings.filter((b) => b.subjectKey === 'scene:s5') },
  { key: 'prop:p2', kind: 'prop', id: 'p2', name: '黄铜怀表', refs: bindings.filter((b) => b.subjectKey === 'prop:p2') },
];
const characters = [
  { id: 'c1', name: '李艾艾', gender: '女', age: '28岁', voicePrompt: '温柔细腻的年轻女声，语速平稳。' },
] as any;
const props = [{ id: 'p2', name: '黄铜怀表', description: '表盖刻着缠枝纹' }] as any;

const prefix = renderSubjectPrefix(subjects, characters, props);
console.log(prefix.split('\n').map((l) => `      ${l}`).join('\n'));
const charLine = prefix.split('\n')[0];
ok('角色行首匹配后端 OPENH3_CHARACTER_LINE_RE', /^\s*-\s*李艾艾（女）：/.test(charLine), charLine);
ok('行首括号里只有性别(年龄在行身)', !/（[^）]*岁[^）]*）/.test(charLine.split('：')[0]));
ok('面部图前有面部语义词', /面部|五官|长相/.test(charLine.split('[图4]')[0]));
ok('装束图前有装束语义词', /穿搭|造型|装束/.test(charLine.split('[图1]')[0]));
eq('场景行格式', prefix.split('\n')[1], '- 场景：参考 [图5]（滨江酒店宴会厅），图片仅做风格参考，实际场景要按剧情描述和需要进行调整');
eq('道具行格式', prefix.split('\n')[2], '- 道具：参考 [图9]（黄铜怀表），表盖刻着缠枝纹');

console.log('\n=== 3. 占位符往返 ===');
const numMap = buildPrefixNumberMap(bindings);
const saved = prefixTextToTemplate(prefix, numMap);
console.log(`      ${saved.template.split('\n')[0]}`);
eq('往返一致', prefixTemplateToText(saved.template, bindings).text, prefix);
eq('裸编号被剔除', prefixTextToTemplate('参考 [图99] 的脸', numMap).template, '参考  的脸');
eq('裸编号被记录', prefixTextToTemplate('参考 [图99] 的脸', numMap).droppedNumbers, [99]);
eq('资产删除后占位符失效(不留悬空引用)', prefixTemplateToText('{{ref:char:zz:face}}', bindings).text, '');
eq('失效键被记录', prefixTemplateToText('{{ref:char:zz:face}}', bindings).missingKeys, ['char:zz:face']);

console.log('\n=== 4. 护栏 C:花括号净化 ===');
eq('花括号被剔除', sanitizePrefixText('备注 {这里不是台词}').text, '备注 ');
eq('剔除计数', sanitizePrefixText('a {x} b {y}').droppedBraces, 2);

console.log('\n=== 5. 护栏 B:结构自愈 ===');
const broken = '- 李艾艾：{{ref:char:c1:face}} 与 {{ref:char:c1:portrait}}';
const repaired = repairSubjectPrefix(broken, subjects, bindings);
console.log(`      ${repaired.text}`);
ok('行首被补回', /^\s*-\s*李艾艾（女）：/.test(repaired.text), repaired.text);
ok('面部语义锚点被补回', /专属面部五官长相全程锁定完美复刻/.test(repaired.text), repaired.text);
ok('装束语义锚点被补回', /穿衣穿搭造型、装束样式严格遵守/.test(repaired.text), repaired.text);
ok('修复项有记录', repaired.repairs.length >= 2, JSON.stringify(repaired.repairs));
ok('修复后同一行有 2 个引用', [...repaired.text.matchAll(/\{\{ref:([^}]+)\}\}/g)].length === 2);

console.log('\n=== 6. 护栏 A:孤儿图检测 ===');
eq(
  '全孤儿(正文与前缀都没引用)',
  collectUnreferencedBindings('镜头1：李艾艾快步走上前', bindings).map((o) => o.key).sort(),
  ['char:c1:face', 'char:c1:portrait', 'prop:p2:img', 'scene:s5:img'],
);
eq('有引用则不孤儿', collectUnreferencedBindings(prefix, bindings).map((o) => o.key), []);

console.log('\n=== 7. 主体清单装配(IR 主体清单为准) ===');
const specs = [
  { kind: 'char' as const, id: 'c1', name: '李艾艾', age: '28岁', portraitName: '夜间睡衣照' },
  { kind: 'scene' as const, id: 's5', name: '滨江酒店宴会厅' },
  { kind: 'prop' as const, id: 'p2', name: '黄铜怀表' },
];
const manifestSubjects = buildSubjectManifest({
  characters: [{ id: 'c1', name: '李艾艾', gender: '女', age: '28岁' }] as any,
  scenes: [{ id: 's5', name: '滨江酒店宴会厅' }] as any,
  props: [{ id: 'p2', name: '黄铜怀表' }] as any,
  specs,
  bindings,
});
eq('主体成员与顺序 = IR 清单', manifestSubjects.map((m) => `${m.kind}:${m.name}`), [
  'char:李艾艾',
  'scene:滨江酒店宴会厅',
  'prop:黄铜怀表',
]);
eq('角色的参考图绑定不丢(2026-11-11 回归:key 不匹配会全丢)', manifestSubjects[0].refs.map((r) => r.key).sort(), [
  'char:c1:face',
  'char:c1:portrait',
]);
eq('场景绑定不丢', manifestSubjects[1].refs.map((r) => r.key), ['scene:s5:img']);
eq('道具绑定不丢', manifestSubjects[2].refs.map((r) => r.key), ['prop:p2:img']);
eq('角色年龄取 IR 令牌的值', manifestSubjects[0].age, '28岁');

console.log(`\n===== 通过 ${pass} / 失败 ${fail} =====\n`);
process.exit(fail === 0 ? 0 : 1);
