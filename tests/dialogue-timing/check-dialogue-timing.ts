/**
 * 对白时长体检 纯函数验证脚本(2026-11-15)
 *
 * 覆盖 app/creator/src/modules/create/drama/workflow/utils/dialogueTiming.ts 的关键口径:
 *   - stripLineSpeaker:有角色名白名单时按已知角色切(复合对白可正确剥离);
 *     台词正文里的冒号("下午三点的船票：买好了")不被误剥;无白名单时只剥行首一个(保守多算)
 *   - countDialogueChars:含标点、去空白、不含说话人前缀
 *   - requiredDialogueSeconds:字数 ÷ 5 字/秒 + 1 秒停顿
 *   - checkShotDialogueTiming:装不下判定 / dialogue 缺失标 unknown / duration 缺失兜底
 *   - dialogueOverrunSeconds:整段缺口秒数
 *   - formatDialogueTimingWarning:文案含镜号/字数/需要秒数,且区分"装不下"与"无法核算"
 *
 * 用法(仓库根目录,node 22+ 原生 TS 类型擦除运行;前端包是 ESM("type":"module"),
 *       故 import 必须带 .ts 扩展名):
 *   node --experimental-strip-types --experimental-detect-module --no-warnings \
 *     tests/dialogue-timing/check-dialogue-timing.ts
 */
import {
  checkEpisodeDialogueCapacity,
  checkShotDialogueTiming,
  countDialogueChars,
  dialogueOverrunSeconds,
  extractShotDialogueText,
  formatDialogueTimingWarning,
  formatEpisodeCapacityWarning,
  requiredDialogueSeconds,
  stripLineSpeaker,
} from '../../app/creator/src/modules/create/drama/workflow/utils/dialogueTiming.ts';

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

console.log('\n[1] stripLineSpeaker —— 有角色名白名单');
eq(
  '普通"说话人：台词"剥掉前缀',
  stripLineSpeaker('王老板：赵师傅！明天上午十点半。', ['王老板', '赵木木']),
  '赵师傅！明天上午十点半。',
);
eq(
  '复合对白：行内第二个说话人前缀也剥掉',
  stripLineSpeaker('李丝丝：有人？…我先坐这儿。贺楠楠：你坐前面去，听得清楚。', ['李丝丝', '贺楠楠']),
  '有人？…我先坐这儿。你坐前面去，听得清楚。',
);
eq(
  '台词正文里的冒号不被误剥（"下午三点的船票：买好了"）',
  stripLineSpeaker('李丝丝：下午三点的船票：买好了', ['李丝丝']),
  '下午三点的船票：买好了',
);
eq(
  '角色名带年龄后缀时按互为前缀判定',
  stripLineSpeaker('贺楠楠-青年：我先走了', ['贺楠楠-青年', '贺楠楠']),
  '我先走了',
);

console.log('\n[2] stripLineSpeaker —— 无角色名白名单（保守：只剥行首，宁可多算不可少算）');
eq(
  '剥掉行首前缀',
  stripLineSpeaker('王老板：赵师傅！', []),
  '赵师傅！',
);
eq(
  '行内复合对白的第二个前缀不剥（宁可多算字）',
  stripLineSpeaker('李丝丝：有人？…我先坐这儿。贺楠楠：你坐前面去。', []),
  '有人？…我先坐这儿。贺楠楠：你坐前面去。',
);

console.log('\n[3] extractShotDialogueText / countDialogueChars');
eq(
  '多行对白拼接',
  extractShotDialogueText({ dialogue: '王老板：几号房？\n赵木木：888包间。' }, ['王老板', '赵木木']),
  '几号房？888包间。',
);
eq('空 dialogue 返回空串', extractShotDialogueText({ dialogue: '' }, []), '');
eq('缺 dialogue 返回空串（不再从 prompt 兜底抽花括号）', extractShotDialogueText({}, []), '');
eq(
  'prompt 里的非对白花括号不会被当成台词',
  extractShotDialogueText({ prompt: '氛围{紧张}，人物说话' } as any, []),
  '',
);
eq('计数含标点', countDialogueChars('几号房？'), 4);
eq('计数去空白', countDialogueChars('几号 房？'), 4);
eq('非字符串返回 0', countDialogueChars(null as any), 0);

console.log('\n[4] requiredDialogueSeconds');
eq('20 字 → 4.3 秒（20/6+1）', Math.round(requiredDialogueSeconds(20) * 10) / 10, 4.3);
eq('30 字 → 6 秒（30/6+1）', requiredDialogueSeconds(30), 6);
eq('104 字 → 18.3 秒（104/6+1）', Math.round(requiredDialogueSeconds(104) * 10) / 10, 18.3);
eq('0 字 → 0', requiredDialogueSeconds(0), 0);

console.log('\n[5] checkShotDialogueTiming');
// 镜1 用实测的真事故数据（104 字塞进 8 秒 = 13 字/秒 = 念经）
const checks = checkShotDialogueTiming(
  [
    {
      duration: 8,
      dialogue:
        '王老板：赵师傅！明天上午十点半，有个VIP大客户，指名道姓要你亲自接待！\n' +
        '赵木木：几号房？\n' +
        '王老板：888包间。对了，客户备注我念给你听啊——本人帅气，怕生，希望师傅温柔一点。\n' +
        '赵木木：……温柔？\n' +
        '王老板：是啊，客户还加了句，最好是个年轻点的帅哥师傅。\n' +
        '赵木木：我五十九。',
    },
    { duration: 6, dialogue: '赵木木：几号房？' },
    { duration: 5, dialogue: '' },
    { duration: 4 },
  ],
  ['王老板', '赵木木'],
);
ok('镜1 装不下判定', checks[0].over === true, JSON.stringify(checks[0]));
ok('镜2 装得下判定', checks[1].over === false, JSON.stringify(checks[1]));
ok('镜3 dialogue 为空 ⇒ unknown（不是 over）', checks[2].unknown === true && checks[2].over === false);
ok('镜4 缺 dialogue 字段 ⇒ unknown', checks[3].unknown === true);
ok(
  '镜1 需要秒数 = 字数/6 + 1',
  Math.abs(checks[0].requiredSeconds - (checks[0].chars / 6 + 1)) < 0.01,
  `chars=${checks[0].chars} required=${checks[0].requiredSeconds}`,
);
ok(
  '镜2 语速 = 字数/时长（4 字 / 6 秒）',
  Math.abs(checks[1].charsPerSecond - checks[1].chars / 6) < 0.01,
  String(checks[1].charsPerSecond),
);

console.log('\n[6] episode 级容量体检（单片段 60 字上限 / story 50）');
{
  const mk = (chars: number) => ({
    duration: 6,
    dialogue: '甲：' + '一二三四五六七八九十'.repeat(Math.ceil(chars / 10)).slice(0, chars),
  });
  const c60 = checkEpisodeDialogueCapacity([mk(60)], ['甲']);
  ok('60 字（上限内）不超', c60.over === false && c60.needEpisodes === 1, JSON.stringify(c60));
  const c61 = checkEpisodeDialogueCapacity([mk(61)], ['甲']);
  ok('61 字超限 ⇒ 需要拆成 2 个片段', c61.over === true && c61.needEpisodes === 2, JSON.stringify(c61));
  const c104 = checkEpisodeDialogueCapacity([mk(104)], ['甲']);
  ok('104 字 ⇒ 需要拆成 2 个片段', c104.over === true && c104.needEpisodes === 2, JSON.stringify(c104));
  const cStory = checkEpisodeDialogueCapacity([mk(56)], ['甲'], 50);
  ok('story 模式上限 50 字 ⇒ 56 字超限', cStory.over === true && cStory.needEpisodes === 2, JSON.stringify(cStory));
  const w = formatEpisodeCapacityWarning(c104, '本片段');
  ok('文案含"2 个片段"', w.includes('2 个片段'), w);
  ok('文案含"念经"', w.includes('念经'), w);
  ok('不超时文案为空', formatEpisodeCapacityWarning(c60, '本片段') === '');
}

console.log('\n[7] dialogueOverrunSeconds');
eq(
  '整段缺口 = 各镜缺口之和（10 字/镜 → 需 2.7 秒，8 秒与 6 秒都装得下 ⇒ 缺口 0）',
  dialogueOverrunSeconds([
    { duration: 8, dialogue: '甲：一二三四五六七八九十' },
    { duration: 6, dialogue: '乙：一二三四五六七八九十' },
  ]),
  0,
);
eq(
  '装不下的镜计入缺口（20 字需 4.3 秒，给 3 秒 ⇒ 缺 1.3 秒）',
  Math.round(dialogueOverrunSeconds([{ duration: 3, dialogue: '甲：一二三四五六七八九十一二三四五六七八九十' }]) * 10) / 10,
  1.3,
);
eq('空数组 → 0', dialogueOverrunSeconds([]), 0);
eq('null → 0', dialogueOverrunSeconds(null), 0);

console.log('\n[8] formatDialogueTimingWarning');
const warnText = formatDialogueTimingWarning(checks, '本片段');
ok('含"镜1"', warnText.includes('镜1'), warnText);
ok('含"字/秒"', warnText.includes('字/秒'), warnText);
ok('含"无法核算"提示（dialogue 缺失）', warnText.includes('无法核算'), warnText);
ok('全部装得下时返回空串', formatDialogueTimingWarning([{ duration: 6, dialogue: '甲：一二三四' }], '本片段') === '');

console.log(`\n结果: ${pass} 通过 / ${fail} 失败\n`);
if (fail > 0) process.exit(1);
